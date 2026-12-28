/* 看电视 - 渲染进程逻辑 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const video = $('video');

  const GROUP_ORDER = ['央视', '卫视', '地方台', '电影', '纪录', '少儿', '春晚', '其他'];

  let sourceChannels = [];
  let allChannels = [];
  let filteredChannels = [];
  let activeGroup = '央视';
  let currentChannel = null;
  let currentSourceIndex = 0;
  let prefs = { favorites: [], pinned: [], deleted: [] };
  let preFullscreenMenuHidden = false;
  let toastTimer = null;

  let hls = null;
  let flvPlayer = null;
  let loadTimer = null;
  let loadRetry = 0;
  let badgeTimer = null;
  let controlsTimer = null;
  let userMuted = false;

  video.muted = false;
  video.volume = 0.8;

  /* ---------------- 工具 ---------------- */
  function normalizeGroup(group) {
    if (!group) return '其他';
    if (/央视|CCTV|中央/i.test(group)) return '央视';
    if (/卫视|卫星/i.test(group)) return '卫视';
    if (/地方|城市|市台|本地/i.test(group)) return '地方台';
    if (/电影/i.test(group)) return '电影';
    if (/纪录/i.test(group)) return '纪录';
    if (/少儿|儿童|动画/i.test(group)) return '少儿';
    if (/春晚/i.test(group)) return '春晚';
    return '其他';
  }

  function channelKey(name) {
    const n = String(name || '').trim();
    const cctv = n.match(/^CCTV\s*[-—_]?\s*(\d+)\s*(\+)?/i);
    if (cctv) return 'cctv' + Number(cctv[1]) + (cctv[2] || '');
    return n
      .toLowerCase()
      .replace(/[\s\-—_·、]/g, '')
      .replace(/(高清|标清|超清|频道|hd|sd|4k)$/i, '');
  }

  function parseM3U(text) {
    const lines = String(text || '').split(/\r?\n/);
    const map = new Map();
    let pending = null;

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#EXTINF')) {
        const attr = (key) => {
          const m = line.match(new RegExp(key + '="([^"]*)"', 'i'));
          return m ? m[1] : '';
        };
        const comma = line.indexOf(',');
        const display = (comma >= 0 ? line.slice(comma + 1) : '').trim();
        const tvgName = attr('tvg-name') || display;
        const name = display || tvgName;
        const group = normalizeGroup(attr('group-title'));
        const logo = attr('tvg-logo');
        pending = { name, group, logo, key: channelKey(name || tvgName) };
        continue;
      }
      if (line.startsWith('#')) continue;
      if (pending && /^(https?:\/\/|rtmp:\/\/)/i.test(line)) {
        if (!pending.name) { pending = null; continue; }
        let item = map.get(pending.key);
        if (!item) {
          item = {
            id: 'ch-' + Math.random().toString(36).slice(2, 9),
            key: pending.key,
            name: pending.name,
            group: pending.group,
            logo: pending.logo,
            urls: []
          };
          map.set(pending.key, item);
        } else if (/咪咕/.test(item.name) && !/咪咕/.test(pending.name)) {
          // 用正式频道名替换备用线路名，保留更清晰的展示
          item.name = pending.name;
          item.group = pending.group;
          item.logo = pending.logo;
        }
        if (!item.urls.includes(line)) item.urls.push(line);
        pending = null;
      }
    }

    return sortChannels(Array.from(map.values()));
  }

  // 央视按频道号排序，其余按名称排序
  function sortChannels(channels) {
    channels.sort((a, b) => {
      const gi = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
      if (gi !== 0) return gi;
      const ac = /^CCTV/i.test(a.name);
      const bc = /^CCTV/i.test(b.name);
      if (ac !== bc) return ac ? -1 : 1;
      const na = a.name.match(/(\d+)/);
      const nb = b.name.match(/(\d+)/);
      if (na && nb) return parseInt(na[1], 10) - parseInt(nb[1], 10);
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return channels;
  }

  // 合并多个源的频道，同名频道保留所有可用线路
  function mergeChannelLists(lists) {
    const map = new Map();
    lists.forEach((channels) => {
      channels.forEach((ch) => {
        let item = map.get(ch.key);
        if (!item) {
          item = { ...ch, urls: [] };
          map.set(ch.key, item);
        } else if (/咪咕/.test(item.name) && !/咪咕/.test(ch.name)) {
          item.name = ch.name;
          item.group = ch.group;
          item.logo = ch.logo;
        }
        ch.urls.forEach((url) => {
          if (!item.urls.includes(url)) item.urls.push(url);
        });
      });
    });
    return sortChannels(Array.from(map.values()));
  }

  /* ---------------- 频道偏好（收藏 / 置顶 / 删除） ---------------- */
  function applyPrefsToChannels() {
    const fav = new Set(prefs.favorites);
    const pin = new Set(prefs.pinned);
    const del = new Set(prefs.deleted);
    allChannels = sourceChannels.filter((c) => !del.has(c.key));
    allChannels.forEach((c) => {
      c.favorite = fav.has(c.key);
      c.pinned = pin.has(c.key);
    });
  }

  function savePrefs() {
    if (window.tvAPI && window.tvAPI.setChannelPrefs) {
      window.tvAPI.setChannelPrefs(prefs).catch(() => {});
    }
  }

  function showToast(text) {
    const el = $('toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
  }

  function findDefaultChannel(channels) {
    return (
      channels.find((c) => c.key === 'cctv1' || /^CCTV[-—\s]?1(综合)?$/i.test(c.name.trim())) ||
      channels.find((c) => c.group === '央视') ||
      channels[0] ||
      null
    );
  }

  function setLoading(title, desc) {
    $('loading-spinner').hidden = false;
    $('state-icon').hidden = true;
    $('state-title').textContent = title || '正在连接频道…';
    $('state-desc').textContent = desc || '';
    $('retry-btn').hidden = true;
    $('center-state').hidden = false;
  }

  function setError(title, desc) {
    $('loading-spinner').hidden = true;
    $('state-icon').hidden = false;
    $('state-title').textContent = title || '播放失败';
    $('state-desc').textContent = desc || '';
    $('retry-btn').hidden = false;
    $('center-state').hidden = false;
  }

  function clearState() {
    $('center-state').hidden = true;
  }

  function showBadge(name) {
    const badge = $('channel-badge');
    badge.innerHTML = '<span class="badge-dot"></span><span></span>';
    badge.lastElementChild.textContent = name;
    badge.hidden = false;
    requestAnimationFrame(() => badge.classList.add('show'));
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => badge.classList.remove('show'), 4200);
  }

  /* ---------------- 播放 ---------------- */
  function stopCurrent() {
    clearTimeout(loadTimer);
    if (hls) {
      try { hls.destroy(); } catch (e) {}
      hls = null;
    }
    if (flvPlayer) {
      try { flvPlayer.pause(); flvPlayer.unload(); flvPlayer.detachMediaElement(); flvPlayer.destroy(); } catch (e) {}
      flvPlayer = null;
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
    $('ctrl-play').querySelector('.icon-play').hidden = false;
    $('ctrl-play').querySelector('.icon-pause').hidden = true;
  }

  function tryNextSource() {
    if (!currentChannel) return setError('无法播放', '该频道暂无可用线路，请切换其他频道。');
    if (loadRetry < currentChannel.urls.length - 1) {
      loadRetry += 1;
      currentSourceIndex = (currentSourceIndex + 1) % currentChannel.urls.length;
      playChannel(currentChannel, currentSourceIndex, true);
    } else {
      setError('播放失败', '已尝试全部线路仍无法连接，可能是源暂时失效。可点击重试或切换频道。');
    }
  }

  function armLoadTimeout() {
    clearTimeout(loadTimer);
    loadTimer = setTimeout(() => {
      if (video.readyState < 2) tryNextSource();
    }, 20000);
  }

  function handlePlayError(err) {
    console.warn('播放错误:', err && (err.message || err.type || err));
    tryNextSource();
  }

  function playChannel(channel, sourceIndex, isRetry) {
    if (!channel || !channel.urls.length) return;
    const retryCount = isRetry ? loadRetry : 0;
    stopCurrent();
    loadRetry = retryCount;
    currentChannel = channel;
    currentSourceIndex = sourceIndex || 0;
    const url = channel.urls[currentSourceIndex % channel.urls.length];

    $('current-name').textContent = channel.name;
    document.title = channel.name + ' - 看电视';
    showBadge(channel.name);
    setLoading('正在播放 ' + channel.name, isRetry ? '正在尝试备用线路…' : '正在连接直播流…');
    renderChannelList();
    updateActiveItem();

    const isHls = /\.m3u8($|\?|#)/i.test(url) || /hls/i.test(url);
    const isFlv = /\.flv($|\?|#)/i.test(url) || /flv/i.test(url);

    try {
      if (isHls && window.Hls && Hls.isSupported()) {
        hls = new Hls({
          lowLatencyMode: true,
          enableWorker: true,
          maxBufferLength: 12,
          maxMaxBufferLength: 24,
          backBufferLength: 10,
          fragLoadingMaxRetry: 1,
          manifestLoadingMaxRetry: 1,
          levelLoadingMaxRetry: 1
        });
        hls.loadSource(url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          video.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            handlePlayError('网络错误');
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            try { hls.recoverMediaError(); } catch (e) { handlePlayError('媒体错误'); }
          } else {
            handlePlayError('未知错误');
          }
        });
      } else if (isHls && video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url;
        video.play().catch(() => {});
      } else if (isFlv && window.flvjs && flvjs.isSupported()) {
        flvPlayer = flvjs.createPlayer(
          { type: 'flv', url: url, isLive: true, cors: true },
          { enableWorker: true, lazyLoad: false }
        );
        flvPlayer.attachMediaElement(video);
        flvPlayer.load();
        flvPlayer.play().catch(() => {});
        flvPlayer.on(flvjs.Events.ERROR, () => handlePlayError('FLV 流错误'));
      } else {
        video.src = url;
        video.play().catch(() => {});
      }
    } catch (e) {
      setError('播放出错', e.message || String(e));
      return;
    }
    armLoadTimeout();
  }

  // 首播开始后（或启动 8 秒后）再加载台标，避免拖慢首屏
  function loadVisibleLogos() {
    document.querySelectorAll('.ch-logo img[data-src]').forEach((img) => {
      img.src = img.dataset.src;
      delete img.dataset.src;
    });
  }

  video.addEventListener('playing', () => {
    clearTimeout(loadTimer);
    clearState();
    $('ctrl-play').querySelector('.icon-play').hidden = true;
    $('ctrl-play').querySelector('.icon-pause').hidden = false;
    setTimeout(loadVisibleLogos, 400);
  });
  video.addEventListener('error', () => {
    if (video.error && video.error.code === 1) return; // 切换源时的正常中断
    if (currentChannel) handlePlayError('视频加载失败');
  });

  /* ---------------- 菜单渲染 ---------------- */
  function centerActiveGroupTab(smooth) {
    const box = $('group-tabs');
    const active = box.querySelector('.group-tab.active');
    if (!active || !box.clientWidth) return;
    // 给首尾留出足够空间，让任意分类都能滚动到正中
    let maxW = 0;
    box.querySelectorAll('.group-tab').forEach((b) => {
      maxW = Math.max(maxW, b.offsetWidth);
    });
    const pad = Math.max(14, Math.round((box.clientWidth - maxW) / 2));
    box.style.paddingLeft = pad + 'px';
    box.style.paddingRight = pad + 'px';

    const boxRect = box.getBoundingClientRect();
    const tabRect = active.getBoundingClientRect();
    const offset = (tabRect.left + tabRect.width / 2) - (boxRect.left + boxRect.width / 2);
    const target = box.scrollLeft + offset;
    const max = Math.max(0, box.scrollWidth - box.clientWidth);
    const left = Math.min(Math.max(0, target), max);
    if (smooth && typeof box.scrollTo === 'function') {
      box.scrollTo({ left, behavior: 'smooth' });
    } else {
      box.scrollLeft = left;
    }
  }

  function renderGroupTabs() {
    const groups = new Set(allChannels.map((c) => c.group));
    const list = GROUP_ORDER.filter((g) => groups.has(g));
    if (!list.includes('收藏')) list.unshift('收藏');
    if (!list.includes('全部')) list.unshift('全部');
    if (!list.includes(activeGroup)) activeGroup = list[0] || '全部';
    const box = $('group-tabs');
    box.innerHTML = '';
    list.forEach((g) => {
      const btn = document.createElement('button');
      btn.className = 'group-tab' + (g === activeGroup ? ' active' : '');
      btn.textContent = g;
      btn.dataset.group = g;
      btn.addEventListener('click', () => {
        activeGroup = g;
        box.querySelectorAll('.group-tab').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        centerActiveGroupTab(true);
        renderChannelList();
      });
      box.appendChild(btn);
    });
    centerActiveGroupTab(false);
  }

  function applyFilter() {
    const term = $('search').value.trim().toLowerCase();
    let list;
    if (term) {
      list = allChannels.filter((c) => c.name.toLowerCase().includes(term) || c.group.includes(term));
    } else if (activeGroup === '全部') {
      list = allChannels.slice();
    } else if (activeGroup === '收藏') {
      list = allChannels.filter((c) => c.favorite);
    } else {
      list = allChannels.filter((c) => c.group === activeGroup);
    }
    // 置顶频道始终排在所属分组最前
    list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    filteredChannels = list;
    $('channel-count').textContent = filteredChannels.length;
  }

  function renderChannelList() {
    applyFilter();
    const box = $('channel-list');
    box.innerHTML = '';
    if (!filteredChannels.length) {
      const tip = document.createElement('div');
      tip.className = 'empty-tip';
      tip.textContent = activeGroup === '收藏' && !$('search').value.trim()
        ? '还没有收藏的频道\n在频道上右键即可收藏'
        : '没有找到匹配的频道\n换个关键词试试';
      tip.style.whiteSpace = 'pre-line';
      box.appendChild(tip);
      return;
    }
    const frag = document.createDocumentFragment();
    filteredChannels.forEach((ch) => {
      const item = document.createElement('div');
      item.className = 'channel-item' + (currentChannel && currentChannel.id === ch.id ? ' active' : '');
      item.dataset.id = ch.id;

      const logo = document.createElement('div');
      logo.className = 'ch-logo';
      const initial = document.createElement('span');
      initial.className = 'ch-initial';
      initial.textContent = ch.name.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 2).toUpperCase();
      logo.appendChild(initial);
      if (ch.logo) {
        // 台标延迟到首播开始后再下载，避免抢占启动带宽
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.dataset.src = ch.logo;
        img.alt = '';
        img.style.display = 'none';
        img.addEventListener('load', () => {
          initial.style.display = 'none';
          img.style.display = '';
        });
        img.addEventListener('error', () => img.remove());
        logo.appendChild(img);
      }

      const meta = document.createElement('div');
      meta.className = 'ch-meta';
      const name = document.createElement('span');
      name.className = 'ch-name';
      name.textContent = ch.name;
      const sub = document.createElement('span');
      sub.className = 'ch-sub';
      sub.textContent = ch.group + ' · ' + ch.urls.length + ' 条线路';
      meta.appendChild(name);
      meta.appendChild(sub);

      item.appendChild(logo);
      item.appendChild(meta);
      if (ch.favorite || ch.pinned) {
        const flags = document.createElement('span');
        flags.className = 'ch-flags';
        if (ch.favorite) {
          flags.insertAdjacentHTML('beforeend',
            '<svg class="ch-flag star" viewBox="0 0 20 20"><path d="M10 2.2l2.4 5 5.5.8-4 3.9.9 5.5-4.8-2.5-4.8 2.5.9-5.5-4-3.9 5.5-.8z"/></svg>');
        }
        if (ch.pinned) {
          flags.insertAdjacentHTML('beforeend',
            '<svg class="ch-flag pin" viewBox="0 0 20 20"><path d="M9 2.5h2l.6 5.2 3.4 2.6v1.5H5v-1.5l3.4-2.6zM10 11.8v5.7"/></svg>');
        }
        item.appendChild(flags);
      }
      if (currentChannel && currentChannel.id === ch.id) {
        const dot = document.createElement('span');
        dot.className = 'ch-live';
        item.appendChild(dot);
      }
      item.addEventListener('click', () => playChannel(ch, 0));
      item.addEventListener('contextmenu', (e) => openChannelContextMenu(e, ch, item));
      frag.appendChild(item);
    });
    box.appendChild(frag);
    updateActiveItem();
  }

  function updateActiveItem() {
    document.querySelectorAll('.channel-item').forEach((el) => {
      const on = !!(currentChannel && el.dataset.id === currentChannel.id);
      el.classList.toggle('active', on);
      let dot = el.querySelector('.ch-live');
      if (on && !dot) {
        dot = document.createElement('span');
        dot.className = 'ch-live';
        el.appendChild(dot);
      } else if (!on && dot) {
        dot.remove();
      }
    });
  }

  function scrollToActive() {
    const el = document.querySelector('.channel-item.active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }

  /* ---------------- 频道右键菜单 ---------------- */
  const CTX_ICONS = {
    star: '<svg viewBox="0 0 20 20"><path d="M10 2.5l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z"/></svg>',
    pin: '<svg viewBox="0 0 20 20"><path d="M9 2.5h2l.6 5.2 3.4 2.6v1.5H5v-1.5l3.4-2.6zM10 11.8v5.7"/></svg>',
    switch: '<svg viewBox="0 0 20 20"><path d="M4 6h11l-2.5-2.5M16 14H5l2.5 2.5"/></svg>',
    trash: '<svg viewBox="0 0 20 20"><path d="M4 5.5h12M8 5.5V3.8h4v1.7M6 5.5l.8 11h6.4l.8-11M8.5 8.5v5M11.5 8.5v5"/></svg>'
  };

  function closeContextMenu() {
    const menu = $('channel-context-menu');
    if (!menu.hidden) menu.hidden = true;
    document.querySelectorAll('.channel-item.context-target').forEach((el) => el.classList.remove('context-target'));
  }

  function openChannelContextMenu(e, ch, item) {
    e.preventDefault();
    e.stopPropagation();
    closeContextMenu();
    item.classList.add('context-target');

    const menu = $('channel-context-menu');
    menu.innerHTML = '';
    const addItem = (label, iconKey, action, cls) => {
      const btn = document.createElement('button');
      btn.className = 'ctx-item' + (cls ? ' ' + cls : '');
      btn.type = 'button';
      btn.innerHTML = CTX_ICONS[iconKey] + '<span></span>';
      btn.lastElementChild.textContent = label;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeContextMenu();
        action();
      });
      menu.appendChild(btn);
    };

    addItem(ch.favorite ? '取消收藏' : '收藏频道', 'star',
      () => toggleFavorite(ch), ch.favorite ? 'checked' : '');
    addItem(ch.pinned ? '取消置顶' : '置顶频道', 'pin',
      () => togglePinned(ch), ch.pinned ? 'checked' : '');
    addItem('切换线路', 'switch', () => {
      if (currentChannel && currentChannel.key === ch.key && ch.urls.length > 1) {
        currentSourceIndex = (currentSourceIndex + 1) % ch.urls.length;
        playChannel(ch, currentSourceIndex);
      } else {
        playChannel(ch, 0);
      }
    });
    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    menu.appendChild(sep);
    addItem('删除频道', 'trash', () => deleteChannel(ch), 'danger');

    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    let x = e.clientX;
    let y = e.clientY;
    if (x + rect.width > window.innerWidth - 8) x = Math.max(8, e.clientX - rect.width);
    if (y + rect.height > window.innerHeight - 8) y = Math.max(8, e.clientY - rect.height);
    menu.style.left = Math.max(8, x) + 'px';
    menu.style.top = Math.max(8, y) + 'px';
  }

  function toggleFavorite(ch) {
    const i = prefs.favorites.indexOf(ch.key);
    const added = i < 0;
    if (added) prefs.favorites.push(ch.key);
    else prefs.favorites.splice(i, 1);
    ch.favorite = added;
    savePrefs();
    renderChannelList();
    showToast(added ? '已收藏 ' + ch.name : '已取消收藏');
  }

  function togglePinned(ch) {
    const i = prefs.pinned.indexOf(ch.key);
    const added = i < 0;
    if (added) prefs.pinned.push(ch.key);
    else prefs.pinned.splice(i, 1);
    ch.pinned = added;
    savePrefs();
    renderChannelList();
    showToast(added ? '已置顶 ' + ch.name : '已取消置顶');
  }

  function deleteChannel(ch) {
    if (!prefs.deleted.includes(ch.key)) prefs.deleted.push(ch.key);
    prefs.favorites = prefs.favorites.filter((k) => k !== ch.key);
    prefs.pinned = prefs.pinned.filter((k) => k !== ch.key);
    savePrefs();
    const wasCurrent = currentChannel && currentChannel.key === ch.key;
    applyPrefsToChannels();
    renderGroupTabs();
    renderChannelList();
    if (wasCurrent) {
      const next = filteredChannels[0] || allChannels[0];
      if (next) playChannel(next, 0);
      else {
        stopCurrent();
        setError('没有可播放的频道', '可在设置中恢复已删除的频道');
      }
    }
    showToast('已删除 ' + ch.name + '，可在设置中恢复');
  }

  function updateRestoreRow() {
    const n = prefs.deleted.length;
    $('restore-row').hidden = n === 0;
    $('restore-tip').textContent = '已删除 ' + n + ' 个频道';
  }

  function restoreDeleted() {
    const n = prefs.deleted.length;
    if (!n) return;
    prefs.deleted = [];
    savePrefs();
    applyPrefsToChannels();
    renderGroupTabs();
    renderChannelList();
    updateRestoreRow();
    showToast('已恢复 ' + n + ' 个频道');
  }

  /* ---------------- 菜单显示/隐藏 ---------------- */
  function toggleMenu(force) {
    const hide = typeof force === 'boolean' ? force : !document.body.classList.contains('menu-hidden');
    document.body.classList.toggle('menu-hidden', hide);
    $('menu-floater').hidden = !hide || document.body.classList.contains('fullscreen');
    if (!hide) requestAnimationFrame(() => centerActiveGroupTab(false));
  }

  /* ---------------- 频道切换 ---------------- */
  function stepChannel(delta) {
    const list = filteredChannels.length ? filteredChannels : allChannels;
    if (!list.length) return;
    const idx = list.findIndex((c) => currentChannel && c.id === currentChannel.id);
    const next = (idx + delta + list.length) % list.length;
    playChannel(list[next], 0);
    const el = document.querySelector('.channel-item.active');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    $('btn-min').addEventListener('click', () => window.tvAPI.minimize());
    $('btn-max').addEventListener('click', () => window.tvAPI.maximize());
    $('btn-close').addEventListener('click', () => window.tvAPI.close());
    $('btn-full').addEventListener('click', toggleFullscreen);
    $('ctrl-full').addEventListener('click', toggleFullscreen);
    $('hide-menu').addEventListener('click', () => toggleMenu(true));
    $('ctrl-menu').addEventListener('click', () => toggleMenu());
    $('menu-floater').addEventListener('click', () => toggleMenu(false));
    $('retry-btn').addEventListener('click', () => {
      if (currentChannel) playChannel(currentChannel, 0);
    });
    $('ctrl-prev').addEventListener('click', () => stepChannel(-1));
    $('ctrl-next').addEventListener('click', () => stepChannel(1));
    $('ctrl-source').addEventListener('click', () => {
      if (!currentChannel) return;
      currentSourceIndex = (currentSourceIndex + 1) % currentChannel.urls.length;
      playChannel(currentChannel, currentSourceIndex);
    });
    $('ctrl-play').addEventListener('click', () => {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    });
    $('ctrl-mute').addEventListener('click', () => {
      userMuted = !userMuted;
      video.muted = userMuted;
      $('ctrl-mute').querySelector('.icon-vol').hidden = userMuted;
      $('ctrl-mute').querySelector('.icon-muted').hidden = !userMuted;
    });
    $('volume').addEventListener('input', (e) => {
      video.volume = Number(e.target.value) / 100;
      if (video.volume > 0 && userMuted) {
        userMuted = false;
        video.muted = false;
        $('ctrl-mute').querySelector('.icon-vol').hidden = false;
        $('ctrl-mute').querySelector('.icon-muted').hidden = true;
      }
    });
    $('search').addEventListener('input', () => {
      $('clear-search').hidden = !$('search').value;
      renderChannelList();
    });
    $('clear-search').addEventListener('click', () => {
      $('search').value = '';
      $('clear-search').hidden = true;
      renderChannelList();
    });
    $('refresh-source').addEventListener('click', refreshSource);
    $('open-settings').addEventListener('click', openSettings);
    $('modal-close').addEventListener('click', closeSettings);
    $('settings-modal').addEventListener('click', (e) => {
      if (e.target === $('settings-modal')) closeSettings();
    });
    $('source-reset').addEventListener('click', () => { $('source-input').value = ''; });
    $('source-save').addEventListener('click', saveSource);
    $('restore-deleted').addEventListener('click', restoreDeleted);

    $('channel-context-menu').addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', closeContextMenu);
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('.channel-item')) closeContextMenu();
    });
    window.addEventListener('scroll', closeContextMenu, true);
    window.addEventListener('blur', closeContextMenu);

    window.addEventListener('resize', () => {
      closeContextMenu();
      centerActiveGroupTab(false);
    });

    $('player-area').addEventListener('dblclick', (e) => {
      if (e.target.closest('.controls')) return;
      toggleFullscreen();
    });
    $('player-area').addEventListener('mousemove', () => {
      $('controls').classList.add('show');
      clearTimeout(controlsTimer);
      controlsTimer = setTimeout(() => $('controls').classList.remove('show'), 3000);
    });

    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      switch (e.key) {
        case 'F11':
        case 'f11':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'Escape':
          if (!$('channel-context-menu').hidden) {
            closeContextMenu();
          } else if (!$('settings-modal').hidden) {
            closeSettings();
          } else {
            window.tvAPI.exitFullscreen();
          }
          break;
        case ' ':
          e.preventDefault();
          $('ctrl-play').click();
          break;
        case 'ArrowUp':
          e.preventDefault();
          stepChannel(-1);
          break;
        case 'ArrowDown':
          e.preventDefault();
          stepChannel(1);
          break;
        case 'h':
        case 'H':
          toggleMenu();
          break;
        case 'm':
        case 'M':
          $('ctrl-mute').click();
          break;
      }
    });

    window.tvAPI.onFullscreenChanged(applyFullscreenState);
    window.tvAPI.onMaximizedChanged((value) => {
      $('btn-max').title = value ? '还原' : '最大化';
    });
  }

  function applyFullscreenState(value) {
    const fs = !!value;
    document.body.classList.toggle('fullscreen', fs);
    // 全屏时自动收起频道列表（按 h 可唤出）；退出全屏恢复进入前的菜单状态
    if (fs) {
      preFullscreenMenuHidden = document.body.classList.contains('menu-hidden');
      toggleMenu(true);
    } else {
      toggleMenu(preFullscreenMenuHidden);
    }
    $('btn-full').title = fs ? '退出全屏' : '全屏';
    $('ctrl-full').title = fs ? '退出全屏' : '全屏';
  }

  function toggleFullscreen() {
    window.tvAPI.getWindowState().then((state) => {
      window.tvAPI.setFullscreen(!state.fullscreen);
    });
  }

  /* ---------------- 源设置 ---------------- */
  function openSettings() {
    window.tvAPI.getSource().then((s) => {
      $('source-input').value = s.customSource || '';
      updateRestoreRow();
      $('settings-modal').hidden = false;
    });
  }

  function closeSettings() {
    $('settings-modal').hidden = true;
  }

  function saveSource() {
    const url = $('source-input').value.trim();
    window.tvAPI.setSource(url).then(() => {
      closeSettings();
      refreshSource();
    });
  }

  function setSourceStatus(text, error) {
    $('source-status').textContent = text;
    $('source-status').classList.toggle('error', !!error);
  }

  function useChannels(channels, sourceLabel) {
    if (!channels || !channels.length) return false;
    const previousKey = currentChannel ? currentChannel.key : null;
    sourceChannels = channels;
    applyPrefsToChannels();
    const keep = previousKey ? allChannels.find((c) => c.key === previousKey) : null;
    renderGroupTabs();
    renderChannelList();
    if (keep) {
      currentChannel = keep; // 使用刷新后的最新线路，但不打断当前播放
      currentSourceIndex = 0;
    } else {
      playChannel(findDefaultChannel(channels), 0);
    }
    scrollToActive();
    setSourceStatus(sourceLabel);
    return true;
  }

  async function refreshSource() {
    const btn = $('refresh-source');
    btn.classList.add('spinning');
    setSourceStatus('正在更新频道…');
    try {
      const result = await window.tvAPI.refreshPlaylist();
      if (result && result.ok && result.sources && result.sources.length) {
        const lists = result.sources.map((s) => parseM3U(s.text)).filter((list) => list.length);
        if (lists.length && useChannels(mergeChannelLists(lists), '在线频道 · 已更新')) {
          setSourceStatus(
            '在线源 · ' + new Date(result.updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
          );
        } else {
          setSourceStatus('在线源不可用，使用内置频道', true);
        }
      } else {
        setSourceStatus('在线源不可用，使用内置频道', true);
      }
    } catch (e) {
      setSourceStatus('更新失败，使用内置频道', true);
    } finally {
      btn.classList.remove('spinning');
    }
  }

  /* ---------------- 启动 ---------------- */
  async function init() {
    bindEvents();
    window.tvAPI.getWindowState().then((s) => {
      if (s && s.fullscreen) applyFullscreenState(true);
    });
    setLoading('正在加载频道…', '准备播放中央一套');

    const [bundled, savedPrefs] = await Promise.all([
      window.tvAPI.getBundledPlaylist(),
      window.tvAPI.getChannelPrefs ? window.tvAPI.getChannelPrefs() : Promise.resolve({})
    ]);
    prefs = {
      favorites: (savedPrefs && savedPrefs.favorites) || [],
      pinned: (savedPrefs && savedPrefs.pinned) || [],
      deleted: (savedPrefs && savedPrefs.deleted) || []
    };
    if (!bundled || !useChannels(parseM3U(bundled), '内置频道')) {
      setError('频道列表加载失败', '请检查程序文件是否完整。');
    }

    // 首屏已就绪，关闭启动画面
    window.tvAPI.notifyReady();
    setTimeout(loadVisibleLogos, 8000);

    // 后台静默更新频道列表（延后，避免与首播抢带宽）
    setTimeout(refreshSource, 2500);
    // 每 2 小时自动更新一次
    setInterval(refreshSource, 2 * 60 * 60 * 1000);
  }

  if (window.tvAPI) init();
})();
