/**
 * A stand-in for Google Flow, written by hand for tests. It has the elements that config/selectors.json looks for and
 * the habits that make the real page difficult: options that stay from the last time, menus in layers on top of it, a
 * list that holds only the visible results, players that appear under the mouse, files that need a confirmation.
 * No code, picture or text of an account is taken from Google.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));

/** A real picture of this size, another one for every seed. */
export function png(width, height, seed = 1) {
  const rows = Buffer.alloc((width + 1) * height, 40 + (seed * 31) % 180);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  // Noise, or it would be suspiciously small.
  for (let i = 0, x = seed; i < 40_000 && i < rows.length; i++) if (i % (width + 1)) rows[i] = (x = (x * 48_271) % 2_147_483_647) & 255;
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

/** What runs in the page. */
function app() {
  const $ = (selector, root = document) => root.querySelector(selector);
  const post = (path, body) => fetch(path, { method: 'POST', body: typeof body === 'string' || body instanceof Blob ? body : JSON.stringify(body) });
  const later = (ms, work) => setTimeout(work, ms);
  const icon = (name, more = '') => `<mat-icon role="img" class="mat-icon notranslate google-symbols ${more}" aria-hidden="true">${name}</mat-icon>`;
  const text = (words) => Object.assign(document.createElement('i'), { textContent: words }).innerHTML;
  const id = /^\/project\/([\w-]+)/.exec(location.pathname)?.[1];
  let state;

  // ----- layers on top of the page: the last one is closed first ---------------------------

  const layers = [];
  /** `deaf`: Escape goes past it, only a click beside it helps. `stubborn`: it stays, whatever one does. */
  function open(html, { backdrop = '', style = 'left:40px;top:80px', deaf = false, stubborn = false, closed } = {}) {
    const layer = document.createElement('div');
    layer.className = 'cdk-overlay-popover';
    layer.innerHTML = `${backdrop && `<div class="cdk-overlay-backdrop cdk-overlay-${backdrop}-backdrop cdk-overlay-backdrop-showing"></div>`}<div class="cdk-overlay-pane" style="${style}">${html}</div>`;
    $('.cdk-overlay-container').append(layer);
    const entry = { layer, deaf, stubborn, close: () => {
      if (!layers.includes(entry)) return;
      layers.splice(layers.indexOf(entry), 1);
      // It fades out.
      later(120, () => layer.remove());
      closed?.();
    } };
    $('.cdk-overlay-backdrop', layer)?.addEventListener('click', () => stubborn || entry.close());
    layers.push(entry);
    return entry;
  }
  document.addEventListener('keydown', (e) => {
    const top = layers.findLast((layer) => !layer.deaf);
    if (e.key === 'Escape' && top && !top.stubborn) top.close();
  });

  function toast(words, kind = '') {
    const layer = document.createElement('div');
    layer.innerHTML = `<flow-snackbar class="${kind}" style="position:fixed;right:20px;top:70px"><div class="content">${icon(kind || 'download')}<div class="label">${text(words)}</div></div></flow-snackbar>`;
    $('.cdk-overlay-container').append(layer);
    later(2500, () => layer.remove());
  }

  const dialog = (name, words, more = {}) => open(`<mat-dialog-container role="dialog" aria-modal="true"><${name}><h2>${icon('campaign')}${words}</h2><button class="danger">试用</button></${name}></mat-dialog-container>`, { backdrop: 'dark', ...more });

  // ----- account and projects --------------------------------------------------------------

  const header = `<flow-header-user-icon><div class="header-user-button" role="button" tabindex="0">A</div></flow-header-user-icon>`;
  function account() {
    $('.header-user-button').onclick = () => open(`<flow-account-panel><div role="dialog" aria-label="账号设置"><span class="account-badge">${state.account.plan}</span><a class="switch-account-link danger" href="/danger">切换账号</a>
      <div class="credits-row">${icon('movie_filter_auto')}<a><span class="credits-count">${state.account.credits.toLocaleString('en-US')} 个 Google Flow 点数</span></a><span class="refresh-daily-label">重置时间：1月24日06:12</span></div>
      <div class="credits-row ai-credits-row"><span class="credits-count">18 个 AI 点数</span></div></div></flow-account-panel>`, { backdrop: 'transparent', style: 'right:10px;top:10px', deaf: true });
  }

  function home() {
    const tab = (name, words, on) => `<button role="tab" aria-selected="${on}">${icon(name)}<span>${words}</span></button>`;
    $('app-root').innerHTML = `${header}<div role="tablist">${tab('spark', '首页', true)}${tab('grid_view', '项目', false)}</div><div role="tabpanel">Start with the Agent</div>`;
    account();
    const [, projects] = document.querySelectorAll('[role=tab]');
    projects.onclick = () => later(200, () => {
      projects.setAttribute('aria-selected', 'true');
      $('[role=tabpanel]').innerHTML = `<flow-projects-grid><button type="button" class="projects-grid-new-project-button">${icon('add')}<span>新建项目</span></button></flow-projects-grid>`;
      $('.projects-grid-new-project-button').onclick = async () => location.assign('/project/' + await (await post('/project')).text());
      later(200, () => $('flow-projects-grid').insertAdjacentHTML('beforeend', state.projects.map((p) => `<flow-project-card><a class="project-thumbnail-container" href="/project/${p.id}">open</a><span class="project-title-text">${text(p.name)}</span><button class="danger" aria-label="删除项目">${icon('delete')}</button></flow-project-card>`).join('')));
    });
  }

  // ----- options -------------------------------------------------------------------------------

  // What was chosen the last time is there again. At first nothing is as a task wants it.
  const options = { mode: 'video', type: 'frames', ratio: '9:16', image: 'Nano Banana 2 Lite', video: 'Veo 3.1 - Lite', size: '2K', lines: '720p', seconds: 8, count: 2, ...JSON.parse(localStorage.options ?? '{}') };
  const LENGTHS = Array.from({ length: 13 }, (_, i) => i + 3);
  const RATIOS = { image: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', '1:8'], video: ['16:9', '9:16'] };
  const MODELS = { image: ['Nano Banana 3', 'Nano Banana 2.1', 'Nano Banana 2 Lite'], video: ['Omni 1.2 Flash', 'Veo 3.1 - Lite'] };
  const isVideo = () => options.mode === 'video';
  const isVeo = () => isVideo() && /Veo/.test(options.video);
  /** The words on the page and what is sent must be the same. */
  const chosen = () => (isVideo()
    ? { kind: 'video', type: options.type, ratio: options.ratio, model: options.video, size: isVeo() ? '720p' : options.lines, seconds: isVeo() ? 8 : options.seconds, count: options.count }
    : { kind: 'image', ratio: options.ratio, model: options.image, ...(options.image === 'Nano Banana 3' ? { size: options.size } : {}), count: options.count });
  const price = () => {
    const { kind, size, seconds, count } = chosen();
    return kind === 'image' ? state.quirks.picturePrice ?? 0 : (isVeo() ? 10 : seconds * (size === '360p' ? 1 : 3)) * count;
  };

  let panel;
  function set(change) {
    Object.assign(options, change);
    if (!RATIOS[options.mode].includes(options.ratio)) options.ratio = '16:9';
    localStorage.options = JSON.stringify(options);
    // Angular draws it again: elements that somebody holds on to are gone.
    later(80, () => {
      summary();
      if (panel) drawPanel();
    });
  }

  function summary() {
    const { size, seconds, count, model } = chosen();
    const shape = icon(`crop_${options.ratio.replace(':', '_')}`);
    $('.settings-summary').innerHTML = isVideo() ? `视频 · ${size} · ${seconds} 秒 ${shape} x${count}` : `🍌 ${model} ${shape} x${count}`;
    $('flow-ingredient-bar').innerHTML = '';
    drawFiles();
    ready();
  }

  const toggles = (label, name, items) => `<flow-toggles aria-label="${label}"><mat-button-toggle-group role="radiogroup">${items.map(([value, words, symbol]) => `<mat-button-toggle role="presentation"><button type="button" class="mat-button-toggle-button" role="radio" aria-checked="${options[name] === value}" data-name="${name}" data-value="${value}"><span class="mat-button-toggle-label-content"><span class="toggle-label">${symbol ? icon(symbol, 'toggle-icon') : ''}<span class="toggle-text">${words}</span></span></span></button></mat-button-toggle>`).join('')}</mat-button-toggle-group></flow-toggles>`;

  function drawPanel() {
    const model = options[options.mode];
    $('.settings-content', panel.layer).innerHTML = [
      toggles('模式', 'mode', [['image', '图片', 'image'], ['video', '视频', 'videocam']]),
      isVideo() ? toggles('视频类型', 'type', [['frames', '帧', 'crop_free'], ['ingredients', '素材', 'chrome_extension']]) : '',
      isVideo() ? toggles('宽高比', 'ratio', [['16:9', '横向', 'crop_16_9'], ['9:16', '纵向', 'crop_9_16']])
        : `<flow-aspect-ratio-menu><button type="button" class="aspect-ratio-menu-trigger" aria-haspopup="menu"><span class="aspect-ratio-menu-trigger-label">${options.ratio}</span>${icon('arrow_drop_down')}</button></flow-aspect-ratio-menu>`,
      `<button aria-label="选择模型系列" aria-haspopup="menu"><span class="model-select-trigger-content"> ${isVideo() ? '' : '🍌 '}${model} ${icon('arrow_drop_down')}</span></button>`,
      !isVideo() && model === 'Nano Banana 3' ? toggles('图片分辨率', 'size', [['1K', '1K'], ['2K', '2K']]) + toggles('思考等级', 'thinking', [['low', '低'], ['medium', '中']]) : '',
      isVideo() && !isVeo() ? toggles('分辨率', 'lines', [['360p', '360p'], ['720p', '720p']]) + `<flow-duration-slider><mat-slider><input type="range" min="0" max="12" value="${LENGTHS.indexOf(options.seconds)}"></mat-slider><span class="duration-slider-value">${options.seconds} 秒</span></flow-duration-slider>` : '',
      toggles('输出数量', 'count', [1, 2, 3, 4].map((n) => [n, `x${n}`])),
      '<flow-credit-cost-label></flow-credit-cost-label>',
    ].join('');
    // The price comes a little later, and shows the old one until then.
    const label = $('flow-credit-cost-label', panel.layer);
    label.innerHTML = panel.price ?? '';
    const now = price();
    later(250, () => (label.innerHTML = `<span class="credit-cost-label"><span>${state.quirks.noPrice ? '生成会消耗点数' : `生成将消耗 ${now} 个点数`}</span></span>`));
    if (panel) panel.price = label.innerHTML;
    for (const button of panel.layer.querySelectorAll('[role=radio]')) {
      button.onclick = () => set({ [button.dataset.name]: button.dataset.name === 'count' ? Number(button.dataset.value) : button.dataset.value });
    }
    const slider = $('input[type=range]', panel.layer);
    if (slider) slider.oninput = () => {
      options.seconds = LENGTHS[slider.value];
      $('.duration-slider-value', panel.layer).textContent = `${options.seconds} 秒`;
      localStorage.options = JSON.stringify(options);
      summary();
      label.innerHTML = `<span class="credit-cost-label"><span>生成将消耗 ${price()} 个点数</span></span>`;
    };
    const ratio = $('.aspect-ratio-menu-trigger', panel.layer);
    if (ratio) ratio.onclick = () => choose('aspect-ratio-menu-panel', 'menuitemradio', RATIOS.image, (value) => set({ ratio: value }));
    $('button:has(.model-select-trigger-content)', panel.layer).onclick = () =>
      choose('flow-model-picker-panel', 'menuitem', MODELS[options.mode], (value) => set({ [options.mode]: value }), isVideo() ? '' : '🍌 ');
  }

  function choose(name, role, values, pick, before = '') {
    const menu = open(`<div role="menu" class="mat-mdc-menu-panel flow-menu-panel ${name}">${values.map((value) => `<button role="${role}" ${role === 'menuitemradio' ? `aria-checked="${value === options.ratio}"` : ''}><span class="label">${before}${value}</span><span class="caption">made up</span></button>`).join('')}</div>`, { backdrop: 'transparent', style: 'left:300px;top:60px' });
    menu.layer.querySelectorAll('button').forEach((button, i) => (button.onclick = () => (menu.close(), pick(values[i]))));
  }

  // ----- files -----------------------------------------------------------------------------------

  let files = [];
  function drawFiles() {
    const chip = (file, i) => `<flow-ingredient-chip><flow-image-ingredient-chip><button class="chip-container${file.refused ? ' chip-container-disabled' : ''}" aria-busy="${!!file.busy}" data-at="${i}">${text(file.name)}</button></flow-image-ingredient-chip></flow-ingredient-chip>`;
    const bar = $('flow-ingredient-bar');
    const slot = (at, words) => `<div class="frame-trigger">${files[at] ? chip(files[at], at) : `<button type="button" class="empty-chip" data-slot="${at}">${words}</button>`}</div>`;
    bar.innerHTML = isVideo() && options.type === 'frames' ? `${slot(0, '开始')}<button aria-label="交换">${icon('swap_horiz')}</button>${slot(1, '结束')}` : files.map(chip).join('');
    bar.querySelectorAll('.chip-container').forEach((button) => (button.onclick = () => {
      if (isVideo() && options.type === 'frames') files[button.dataset.at] = undefined;
      else files.splice(button.dataset.at, 1);
      drawFiles();
    }));
    bar.querySelectorAll('.empty-chip').forEach((button) => (button.onclick = () => addMenu(Number(button.dataset.slot))));
  }

  const library = [{ name: 'a file of the user.png', id: 'theirs' }];
  function addMenu(slot) {
    const menu = open(`<flow-add-menu-popover-content><div class="add-menu-popover-container"><h2 class="header-title">选择图像</h2><button class="header-close-btn" aria-label="关闭">${icon('close')}</button>
      <flow-add-menu-side-nav><mat-list-item role="tab" aria-selected="true">图片</mat-list-item><button type="button" class="sidebar-upload-btn">${icon('upload')}上传媒体</button></flow-add-menu-side-nav>
      <input type="text" class="search-input"><flow-add-menu-asset-list></flow-add-menu-asset-list><flow-add-menu-detail-pane><div class="bottom-actions"></div></flow-add-menu-detail-pane></div>
      <input type="file" multiple accept="image/*" hidden></flow-add-menu-popover-content>`, { backdrop: 'dark', style: 'left:30px;bottom:180px' });
    let picked;
    const use = (asset) => {
      const file = { name: asset.name, id: asset.id, busy: true, refused: state.quirks.refuseFile };
      if (slot === undefined) files.push(file);
      else files[slot] = file;
      drawFiles();
      later(400, () => (file.busy = false, drawFiles()));
      menu.close();
    };
    const list = () => {
      const search = $('.search-input', menu.layer).value;
      $('flow-add-menu-asset-list', menu.layer).innerHTML = library.filter((a) => a.name.includes(search)).slice(0, 4).map((a) => `<div role="option" aria-selected="${a === picked}">${text(a.name)}</div>`).join('');
      menu.layer.querySelectorAll('[role=option]').forEach((option) => (option.onclick = () => {
        const asset = library.find((a) => a.name === option.textContent);
        if (asset === picked) return use(asset);
        picked = asset;
        list();
        $('.bottom-actions', menu.layer).innerHTML = '<button class="detail-add-to-prompt-btn">添加到提示</button>';
        $('.detail-add-to-prompt-btn', menu.layer).onclick = () => use(asset);
      }));
    };
    list();
    $('.search-input', menu.layer).oninput = list;
    const input = $('input[type=file]', menu.layer);
    $('.sidebar-upload-btn', menu.layer).onclick = () => input.click();
    input.onchange = () => {
      const [file] = input.files;
      const upload = async () => {
        const answer = await post(`/upload?name=${encodeURIComponent(file.name)}`, file);
        if (!answer.ok) return toast(state.quirks.uploadError ?? '上传失败：不支持此图片', 'error');
        library.unshift({ name: file.name, id: await answer.text() });
        list();
      };
      if (localStorage.rights) return void upload();
      const rights = open(`<mat-dialog-container role="dialog" aria-modal="true"><flow-upload-consent-dialog><h2>您拥有使用权吗？</h2><button>取消</button><div class="agree-actions-group"><button data-for="ever">不再询问</button><button data-for="once">我同意</button></div></flow-upload-consent-dialog></mat-dialog-container>`, { backdrop: 'dark', style: 'left:300px;top:200px' });
      rights.layer.querySelectorAll('.agree-actions-group button').forEach((button) => (button.onclick = () => {
        post('/rights', button.dataset.for);
        localStorage.rights = '1';
        rights.close();
        void upload();
      }));
    };
  }

  // ----- the prompt and its button -----------------------------------------------------------------

  const agentOn = () => state.quirks.agentOnly || localStorage.agent !== 'off';
  const box = () => $('flow-prompt-box .ProseMirror');
  function ready() {
    const button = $('.generate-icon-button');
    const { credits } = state.account;
    const short = price() > credits;
    const warning = $('flow-credit-warning-button');
    if (short && !warning) $('.submit-controls').insertAdjacentHTML('afterbegin', `<flow-credit-warning-button><flow-prompt-warning-button><button aria-describedby="why">${icon('warning')}</button><span id="why" role="tooltip">点数不足，无法执行此操作。请尝试其他设置或升级以获取更多点数。</span></flow-prompt-warning-button></flow-credit-warning-button>`);
    else if (!short) warning?.remove();
    button.disabled = short || !box().innerText.trim();
  }

  function manual() {
    const on = agentOn();
    const agent = `<flow-agent-mode-switch><button aria-pressed="${on}" aria-label="Flow 智能体">${icon('spark')}</button></flow-agent-mode-switch>`;
    $('flow-prompt-box').innerHTML = on
      ? `<flow-creative-agent-prompt-box><flow-base-prompt-box><flow-rich-text-editor><div role="textbox" contenteditable="true" class="ProseMirror"></div></flow-rich-text-editor>${state.quirks.agentOnly ? '' : agent}<button class="settings-trigger-button" hidden></button><flow-generate-icon-button><button type="submit" class="generate-icon-button danger">${icon('arrow_forward')}</button></flow-generate-icon-button></flow-base-prompt-box></flow-creative-agent-prompt-box>`
      : `<flow-base-prompt-box><flow-ingredient-bar></flow-ingredient-bar><flow-rich-text-editor class="prompt-input"><div role="textbox" aria-multiline="true" aria-label="您希望创作什么？" contenteditable="true" class="ProseMirror"><p>${state.quirks.draft ?? '<br>'}</p></div></flow-rich-text-editor>
         <button type="button" aria-haspopup="true" class="add-menu-trigger">${icon('add')}</button>${agent}<div class="submit-controls"><button class="settings-trigger-button" aria-label="设置触发器"><span class="settings-summary"></span></button>
         <flow-generate-icon-button><button type="submit" class="generate-icon-button" aria-label="开始生成" disabled>${icon('arrow_forward')}</button></flow-generate-icon-button></div></flow-base-prompt-box>`;
    const button = $('flow-agent-mode-switch button');
    if (button) button.onclick = () => later(150, () => (localStorage.agent = on ? 'off' : 'on', manual()));
    if (on) return;
    if (state.quirks.leftover) files = [{ name: 'from the last time', id: 'theirs' }];
    summary();
    box().oninput = ready;
    $('.add-menu-trigger').onclick = () => addMenu();
    $('.settings-trigger-button').onclick = () => {
      if (panel) return panel.close();
      panel = open('<flow-prompt-box-settings class="settings-content-overlay"><div class="settings-content"></div></flow-prompt-box-settings>', { style: 'right:300px;bottom:170px;width:340px', closed: () => (panel = undefined) });
      drawPanel();
    };
    $('.generate-icon-button').onclick = submit;
  }

  let local = [];
  async function submit() {
    const wish = { ...chosen(), prompt: box().innerText.replace(/\n+$/, ''), files: files.filter(Boolean).map((f) => f.id), project: id, request: crypto.randomUUID() };
    // Drawn before the site has answered.
    const mine = Array.from({ length: wish.count }, (_, i) => ({ id: `local-${wish.request}-${i}`, kind: wish.kind, state: 'pending', prompt: wish.prompt }));
    if (!state.quirks.slowCards) local.unshift(...mine);
    drawCards();
    const answer = await post('/make', new URLSearchParams({ 'f.req': JSON.stringify([[['MakeMedia', JSON.stringify([wish])]]]), at: 'token' }).toString());
    const words = await answer.text();
    if (answer.ok) await refresh();
    if (!state.quirks.stalePending) local = local.filter((card) => !mine.includes(card));
    drawCards();
    if (!answer.ok && !state.quirks.silent) toast(state.quirks.answer?.toast ?? '出了点问题，请稍后重试', 'error');
    return words;
  }

  // ----- results -----------------------------------------------------------------------------------

  const COLUMNS = 3;
  const ROW = 190;
  const tiles = new Map();
  const signature = Math.random().toString(36).slice(2); // a new one whenever the page is opened

  function content(card) {
    if (card.state === 'pending') return `<flow-pending-tile class="queued"><div class="header"><span class="loading-percentage">${card.percent ?? 0}%</span></div><div class="footer"><div class="text-content"><span class="title">正在生成</span><span class="subtitle">${text(card.prompt)}</span></div><button class="danger">${icon('close')}</button></div></flow-pending-tile>`;
    if (card.state === 'failed') return `<flow-error-tile><div class="error-tile"><div class="error-tile-content"><div class="error-message">${icon('warning', 'error-icon')}<div class="error-title">${text(card.failure.title)}</div><div class="error-subtitle"><span class="error-message-text">${text(card.failure.text)}</span></div><span class="disclaimer-message">${text(card.failure.charge)}</span></div></div><div class="buttons-container"><button class="danger">${icon('refresh')}</button><button class="danger">${icon('delete')}</button></div></div></flow-error-tile>`;
    return card.kind === 'video' ? `<flow-video-tile><img class="thumbnail" src="/thumb/${card.id}?Signature=${signature}"></flow-video-tile>` : `<flow-image-tile><img class="image" data-media-id="${card.id}" src="/image/${card.id}?Signature=${signature}"></flow-image-tile>`;
  }

  function tile(card) {
    const el = document.createElement('flow-grid-tile-container');
    el.setAttribute('role', 'group');
    el.innerHTML = `<flow-tile-container><div class="container">${content(card)}</div></flow-tile-container>`;
    if (card.state === 'failed') el.setAttribute('aria-label', card.prompt);
    if (card.state !== 'ready') return el;
    el.setAttribute('aria-label', card.title);
    const container = $('.container', el);
    el.onmouseenter = () => {
      if (!state.quirks.noHotbar) container.insertAdjacentHTML('beforeend', `<div class="hotbar-container"><button class="danger">${icon('favorite')}</button><button class="more">${icon('more_vert')}</button></div>`);
      container.insertAdjacentHTML('beforeend', `<flow-tile-hover-footer><button class="footer-left">${icon('info')}<span class="footer-title">${text(card.title)}</span></button></flow-tile-hover-footer>`);
      const more = $('.more', el);
      if (more) more.onclick = () => cardMenu(card);
      if (card.kind === 'video') {
        el.playing = later(150, () => ($('flow-video-tile', el).innerHTML = `<video src="/video/${card.id}?Signature=${signature}" preload="auto" muted></video>`));
      }
      info($('.footer-left', el), card);
    };
    el.onmouseleave = () => {
      clearTimeout(el.playing);
      container.querySelectorAll('.hotbar-container, flow-tile-hover-footer').forEach((part) => part.remove());
      if ($('video', el)) $('flow-video-tile', el).outerHTML = content(card);
    };
    el.oncontextmenu = (e) => (e.preventDefault(), cardMenu(card));
    return el;
  }

  function info(button, card) {
    let timer;
    let shown;
    button.onmouseenter = () => (timer = later(500, () => {
      shown = document.createElement('div');
      shown.innerHTML = `<flow-info-panel style="position:fixed;left:20px;bottom:20px"><div class="container"><div class="title" role="heading">${text(card.title)}</div><flow-expandable-prompt><div class="prompt-text"><span class="text-part">${text(card.prompt)}</span></div></flow-expandable-prompt><div class="metadata"><div class="metadata-row">made up</div></div></div></flow-info-panel>`;
      $('.cdk-overlay-container').append(shown);
    }));
    const leave = () => (clearTimeout(timer), later(100, () => shown?.remove()));
    button.onmouseleave = leave;
    button.closest('flow-grid-tile-container').addEventListener('mouseleave', leave);
  }

  function cardMenu(card) {
    const item = (symbol, label, { caption = '', more = '', name = '' } = {}) => `<flow-menu-item><button mat-menu-item class="flow-internal-menu-item ${name}" role="menuitem" ${more}><div class="content">${symbol ? icon(symbol) : ''}<div class="item-text"><div class="label-row"><span class="label">${label}</span></div>${caption && `<div class="caption-row"><span class="caption">${caption}</span></div>`}</div></div></button></flow-menu-item>`;
    const menu = open(`<div role="menu" class="mat-mdc-menu-panel flow-menu-panel"><flow-media-context-menu-items>${item('favorite', '收藏', { name: 'danger' })}${item('download', '下载', { more: 'aria-haspopup="menu"', name: 'sizes' })}${item('content_copy', '复制', { name: 'danger' })}${item('delete', '删除', { name: 'danger' })}</flow-media-context-menu-items></div>`, { backdrop: 'transparent', style: 'left:420px;top:100px' });
    const again = '已高清重塑';
    const sizes = card.kind === 'image'
      ? (card.size === '2K' ? [['2K', '原始尺寸']] : [['1K', '原始尺寸'], ['2K', again]])
      : [['270p', 'GIF 动画'], ...(card.size === '360p' ? [['360p', '原始尺寸'], ['720p', again]] : [['720p', '原始尺寸'], ['1080p', again], ['4K', `${again} · 消耗 50 个点数`]])];
    let list;
    const show = () => {
      if (list) return;
      list = open(`<div role="menu" class="mat-mdc-menu-panel flow-menu-panel">${sizes.map(([size, caption]) => item('', size, { caption })).join('')}</div>`, { style: 'left:640px;top:140px', closed: () => (list = undefined) });
      list.layer.querySelectorAll('button').forEach((button, i) => (button.onclick = async () => {
        const [size, caption] = sizes[i];
        list.close();
        menu.close();
        toast(caption.startsWith(again) ? '正在进行高清重塑…' : '正在下载…');
        const file = await fetch(`/file/${card.id}?size=${size}&paid=${/\d 个点数/.test(caption)}`);
        if (!file.ok) return toast('未能下载媒体内容', 'error');
        Object.assign(document.createElement('a'), { href: URL.createObjectURL(await file.blob()), download: `${card.title}.${card.kind === 'image' ? 'png' : 'mp4'}` }).click();
      }));
    };
    const download = $('.sizes', menu.layer);
    download.onmouseenter = () => later(200, () => layers.includes(menu) && show());
    download.onclick = show;
  }

  /** Only the rows near the visible part are on the page. */
  function drawCards() {
    const list = $('.page-container');
    if (!list) return;
    const cards = [...local, ...state.cards.filter((c) => !c.hidden)];
    const from = Math.max(0, Math.floor(list.scrollTop / ROW) - 1) * COLUMNS;
    const shown = cards.slice(from, from + (Math.ceil(list.clientHeight / ROW) + 2) * COLUMNS);
    $('.cdk-virtual-scroll-spacer').style.height = `${Math.ceil(cards.length / COLUMNS) * ROW}px`;
    $('.empty-project-message').hidden = cards.length > 0;
    const keys = new Set(shown.map((card) => `${card.id} ${card.state}`));
    for (const [key, el] of tiles) if (!keys.has(key)) (el.remove(), tiles.delete(key));
    shown.forEach((card, i) => {
      const key = `${card.id} ${card.state}`;
      const el = tiles.get(key) ?? tile(card);
      tiles.set(key, el);
      const at = from + i;
      el.style.cssText = `position:absolute;width:250px;height:${ROW - 10}px;left:${(at % COLUMNS) * 260}px;top:${Math.floor(at / COLUMNS) * ROW}px`;
      const before = $('.virtual-scroll-container').children[i];
      if (before !== el) $('.virtual-scroll-container').insertBefore(el, before ?? null);
      if (card.percent) $('.loading-percentage', el).textContent = `${card.percent}%`;
    });
  }

  const opened = Date.now();
  async function refresh() {
    state = await (await fetch(`/state?project=${id ?? ''}&opened=${opened}`)).json();
  }

  function project() {
    const { name } = state.projects.find((p) => p.id === id) ?? {};
    if (name === undefined) return void ($('app-root').innerHTML = `${header}<div class="project-load-error-container">找不到这个项目</div>`);
    $('app-root').innerHTML = `${header}<flow-tile-view-header><flow-editable-text><input type="text" class="editable-text-input"></flow-editable-text><button class="danger">${icon('more_vert')}</button></flow-tile-view-header>
      <div class="cdk-virtual-scrollable page-container"><div class="content-container"><cdk-virtual-scroll-viewport class="cdk-virtual-scroll-viewport tiles-container"><div class="virtual-scroll-container"></div><div class="cdk-virtual-scroll-spacer"></div></cdk-virtual-scroll-viewport></div></div>
      <div class="empty-project-message"><span>开始创建或拖放媒体</span></div><flow-prompt-box></flow-prompt-box>`;
    account();
    const input = $('.editable-text-input');
    input.value = name;
    input.onkeydown = (e) => e.key === 'Enter' && post(`/rename?project=${id}`, input.value);
    if (agentOn()) {
      // The chat of the Agent is open next to the results.
      $('app-root').insertAdjacentHTML('beforeend', `<flow-agent-panel><button>${icon(state.quirks.agentOnly ? 'chat' : 'right_panel_close')}</button>What shall we make?</flow-agent-panel>`);
      $('flow-agent-panel button').onclick = () => state.quirks.agentOnly || ($('flow-agent-panel').remove(), manual());
    } else manual();
    drawCards();
    $('.page-container').onscroll = drawCards;
    if (state.quirks.news) later(300, () => dialog('flow-news-dialog', '新功能：试试看'));
    if (state.quirks.stubborn) dialog('flow-terms-dialog', '请先确认新的条款', { stubborn: true });
    setInterval(() => refresh().then(drawCards, () => undefined), 250);
  }

  // Whatever nobody has asked for.
  document.addEventListener('click', (e) => e.target.closest('.danger') && post('/danger', e.target.closest('.danger').outerHTML), true);
  refresh().then(() => later(200, () => {
    if (!state.signedIn && location.pathname !== '/about') return location.replace('/about');
    if (!state.signedIn) return void ($('app-root').innerHTML = '<flow-landing-page><flow-landing-hero>Sign in</flow-landing-hero></flow-landing-page>');
    if (id) project();
    else home();
  }));
}

const PAGE = `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>Made up</title><style>
  body { margin: 0; font: 14px sans-serif; overflow: hidden } :not(:defined) { display: block } [hidden] { display: none !important }
  mat-icon { display: inline-block } flow-ingredient-chip { display: contents }
  flow-header-user-icon { position: fixed; right: 10px; top: 10px; z-index: 1 } .header-user-button { width: 32px; height: 32px }
  .page-container { position: absolute; top: 50px; left: 0; width: 1040px; height: calc(100vh - 230px); overflow: auto } .tiles-container { position: relative }
  .container { position: relative; height: 180px } .thumbnail, .image, video { width: 250px; height: 140px; display: block }
  .hotbar-container { position: absolute; right: 4px; top: 4px } flow-tile-hover-footer { position: absolute; left: 0; bottom: 0 }
  .empty-project-message { position: absolute; left: 300px; top: 300px } flow-prompt-box { position: absolute; left: 200px; bottom: 10px; width: 620px; height: 150px }
  flow-agent-panel { position: absolute; right: 0; top: 50px; width: 360px; bottom: 0; background: #eee } .ProseMirror { min-height: 24px; max-height: 60px; overflow: auto }
  .cdk-overlay-container { position: fixed; inset: 0; pointer-events: none; z-index: 9 } .cdk-overlay-container > * { position: absolute; inset: 0 }
  .cdk-overlay-backdrop { position: absolute; inset: 0; pointer-events: auto } .cdk-overlay-pane { position: absolute; pointer-events: auto; background: #fff }
</style><body><app-root></app-root><div class="cdk-overlay-container"></div><script>(${app})()</script></body></html>`;

/**
 * Starts the site. `quirks` change what the page does, `answer` what it says to the next request:
 *   { status, reason, toast }  it is turned down        { title, text, charge }  it fails while it is being made
 */
export async function openSite({ film }) {
  const site = {
    signedIn: true, account: { credits: 1050, plan: 'PRO' }, quirks: {}, projects: [], renderMs: 700, broken: false,
    /** Every request that asks for results, every upload, every file that was fetched by the page. */
    made: [], uploads: [], files: [], renamed: [], rights: [], danger: [], created: 0,
    /** Called with the project once a request has been taken. */
    onMake: undefined,
  };
  const cards = new Map();
  let seed = 0;
  const stateOf = (card) => (card.failure && Date.now() >= card.at ? 'failed' : Date.now() >= card.at ? 'ready' : 'pending');
  /** Puts a finished or a future result into a project, as if somebody had made it there. */
  site.add = (project, card) => {
    const added = { id: randomUUID(), kind: 'image', title: 'A made-up title', size: '1K', at: 0, seed: ++seed, ...card };
    cards.set(added.id, added);
    project.cards.unshift(added.id);
    return added;
  };
  site.addProject = (name) => {
    const project = { id: randomUUID(), name, cards: [] };
    site.projects.unshift(project);
    return project;
  };
  site.picture = (card, size = card.size) => (size === '2K' ? png(2752, 1536, card.seed) : png(1376, 768, card.seed));
  site.film = (card) => {
    // A box of its own at the end makes every clip another one.
    const box = Buffer.alloc(24 + (card.seed % 50));
    box.writeUInt32BE(box.length, 0);
    box.write('free', 4, 'latin1');
    box.fill(card.seed, 8);
    return Buffer.concat([film, box]);
  };

  site.pictureOf = (id) => site.picture(cards.get(id));
  site.filmOf = (id) => site.film(cards.get(id));

  const make = (body) => {
    const [[[, json]]] = JSON.parse(new URLSearchParams(body).get('f.req'));
    const [wish] = JSON.parse(json);
    site.made.push(wish);
    const { answer } = site.quirks;
    if (answer?.status) return [answer.status, JSON.stringify({ error: { code: answer.status, details: [{ reason: answer.reason }] } })];
    const project = site.projects.find((p) => p.id === wish.project);
    const added = Array.from({ length: wish.count }, () => site.add(project, { ...wish, id: randomUUID(), at: Date.now() + site.renderMs, failure: answer?.text ? answer : undefined }));
    site.onMake?.(project);
    return [200, `)]}'\n\n${JSON.stringify([['wrb.fr', 'MakeMedia', JSON.stringify([wish.project, wish.request, site.quirks.noIds ? [] : added.map((c) => c.id)])]])}`];
  };

  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const [, kind, key] = pathname.split('/');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const send = (status, content, type = 'text/plain') => res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) }).end(content);
    const media = (bytes, type) => {
      const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '') ?? [];
      if (start === undefined) return send(200, bytes, type);
      const last = Math.min(end ? Number(end) : Infinity, Number(start) + 20_000, bytes.length - 1);
      res.setHeader('Content-Range', `bytes ${start}-${last}/${bytes.length}`);
      return send(206, bytes.subarray(Number(start), last + 1), type);
    };
    const card = cards.get(key);
    try {
      if (kind === 'state') {
        const project = site.projects.find((p) => p.id === searchParams.get('project'));
        const { signedIn, account, quirks } = site;
        // The real page shows a failure only until the project is opened again (seen on 2026-12-31).
        const forgotten = (c) => stateOf(c) === 'failed' && c.at < Number(searchParams.get('opened'));
        return send(200, JSON.stringify({
          signedIn, account, quirks, projects: site.projects.map(({ id, name }) => ({ id, name })),
          cards: (project?.cards ?? []).map((id) => cards.get(id)).filter((c) => !forgotten(c)).map((c) => ({ ...c, state: stateOf(c), percent: stateOf(c) === 'pending' ? 1 + Math.round(Math.random() * 98) : undefined })),
        }), 'application/json');
      }
      if (kind === 'make') {
        const [status, answer] = make(body.toString('utf-8'));
        return setTimeout(() => send(status, answer), site.quirks.answerMs ?? 200);
      }
      if (kind === 'project' && req.method === 'POST') {
        site.created++;
        return send(200, site.addProject('12月 27 - 08:00').id);
      }
      if (kind === 'rename') {
        site.renamed.push(body.toString('utf-8'));
        site.projects.find((p) => p.id === searchParams.get('project')).name = body.toString('utf-8');
        return send(200, '');
      }
      if (kind === 'rights' || kind === 'danger') return site[kind].push(body.toString('utf-8') || 'a link'), send(200, '');
      if (kind === 'upload') {
        const upload = { id: randomUUID(), name: searchParams.get('name'), body };
        site.uploads.push(upload);
        return setTimeout(() => (site.quirks.refuseUpload ? send(400, '') : send(200, upload.id)), 300);
      }
      if (kind === 'thumb' && card) return send(200, png(320, 180, card.seed), 'image/png');
      if (kind === 'image' && card) return media(site.picture(card), 'image/png');
      if (kind === 'video' && card) return media(site.film(card), 'video/mp4');
      if (kind === 'file' && card) {
        const size = searchParams.get('size');
        site.files.push(`${size}${searchParams.get('paid') === 'true' ? ' paid' : ''}`);
        if (site.broken) return send(500, '');
        return setTimeout(() => (card.kind === 'image' ? send(200, site.picture(card, size), 'image/png') : send(200, site.film(card), 'video/mp4')), 300);
      }
      // Somebody on the way, such as a proxy, closes the connection.
      if (site.quirks.drop > 0 && (!kind || kind === 'project')) return site.quirks.drop--, res.destroy();
      // Its scripts do not arrive.
      if (site.quirks.blank > 0 && (!kind || kind === 'project')) return site.quirks.blank--, send(200, '<!doctype html><title>Flow</title>', 'text/html');
      return send(200, PAGE, 'text/html; charset=utf-8');
    } catch (e) {
      return send(500, String(e.stack));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return Object.assign(site, {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => (server.closeAllConnections(), server.close()),
  });
}

/** An AI client: the MCP server in a process of its own, with the home of a bench. */
export async function aiClient() {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  let client;
  const ai = {
    /** What is on stdout and is no answer. */
    noise: [],
    /** Also starts it again, as after a restart of the client. */
    async open() {
      await client?.close();
      client = new Client({ name: 'flow-smoke', version: '1.0.0' });
      client.onerror = (e) => ai.noise.push(String(e));
      const args = [path.join(here, '..', 'dist', 'mcp-server.js')];
      await client.connect(new StdioClientTransport({ command: process.execPath, args, env: { ...process.env }, stderr: 'ignore' }));
      await client.listTools(); // From now on every answer is compared with the output schema of its tool.
    },
    /** The answer of a tool: its facts, or the text of its error. */
    async call(name, args = {}) {
      const { content: [{ text }], structuredContent, isError } = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
      if (isError) return text;
      const facts = JSON.parse(text);
      if (structuredContent) assert.deepEqual(facts, JSON.parse(JSON.stringify(structuredContent)));
      return facts;
    },
    /** Waits for a video as an AI does. */
    async fetched(args) {
      for (;;) {
        const now = await ai.call('get_media_task', { ...args, wait_seconds: 5 });
        if (now.status !== 'running') return now;
      }
    },
    /** Until it has been sent. */
    async sent(job_id) {
      for (;;) {
        const now = await ai.call('get_media_task', { job_id, wait_seconds: 1 });
        assert.equal(now.status, 'running', JSON.stringify(now));
        if (now.charged === 'yes') return now;
      }
    },
    close: () => client?.close(),
  };
  await ai.open();
  return ai;
}

/**
 * A home of its own, in which the site has taken the place of Flow. Call it before the bridge is imported: it patches
 * what the bridge asks for its home, here and in every process that is started from here. `own`: locks that a test may
 * leave behind after a part of it, because it holds them itself or because they belong to work in the background.
 */
export async function bench(name, own) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `wib-flow-${name}-`));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  os.homedir = () => home;
  for (const key of Object.keys(process.env)) if (/^(FLOW_|BROWSER_|WIB_|WEB_|DEFAULT_|DISABLED_|SHOW_BROWSER)/.test(key)) delete process.env[key];

  // A real clip, made larger by an empty box at its end.
  const space = Buffer.alloc(60 * 1024);
  space.writeUInt32BE(space.length, 0);
  space.write('free', 4, 'latin1');
  const site = await openSite({ film: Buffer.concat([fs.readFileSync(path.join(here, 'clip.mp4')), space]) });
  // The selectors are those of the real page. Only the address is another one, and the waiting is shorter.
  const config = JSON.parse(fs.readFileSync(path.join(here, '..', 'config', 'selectors.json'), 'utf-8'));
  config.flow.url = `${site.origin}/`;
  Object.assign(config.flow.timeouts, { promptReadyMs: 15_000, controlsMs: 5000, submitMs: 12_000, uploadMs: 15_000, stableMs: 600, pollMs: 300, pauseMs: 60 });
  const selectors = path.join(home, 'selectors.json');
  fs.writeFileSync(selectors, JSON.stringify(config), 'utf-8');
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), WIB_SELECTORS: selectors, LOG_LEVEL: process.env.LOG_LEVEL || 'error',
    PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '15000', BROWSER_VISIBILITY: 'headless',
  });

  const { browserIdFor } = await import('../dist/browser/profiles.js');
  const { resolveBrowser } = await import('../dist/browser/session.js');
  const { stopSharedBrowser } = await import('../dist/browser/broker.js');
  const { heldLocks } = await import('../dist/browser/queue.js');
  const outputDir = path.join(home, 'results');
  fs.mkdirSync(outputDir);
  return {
    site, outputDir, state: path.join(home, '.web-image-bridge', 'flow-state.json'),
    /** One part of a test, with the site as it is at first. The projects and what has been sent stay. */
    step: (t, name, work) => t.test(name, async () => {
      Object.assign(site, { quirks: {}, onMake: undefined, broken: false, renderMs: 700, account: { credits: 1050, plan: 'PRO' } });
      await work();
      assert.deepEqual(heldLocks().filter(({ key }) => !own?.test(key)), [], 'nothing is held up any more');
      assert.deepEqual(site.danger, [], 'nothing was clicked that nobody had asked for');
    }),
    /** The command line, as the user runs it. */
    cli: (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(here, '..', 'dist', 'cli.js'), ...args], { encoding: 'utf-8', windowsHide: true, timeout: 120_000 },
      (error, out, err) => resolve({ code: error ? error.code : 0, out, err }))),
    close: async () => {
      await stopSharedBrowser(browserIdFor(resolveBrowser().id, 'flow'));
      site.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    },
  };
}
