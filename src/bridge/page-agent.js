// chrome.scripting が関数をシリアライズするため、処理と定数は関数内に置く。
export function pageAction(request) {
  const key = '__shirafukaBrowserShareV1';
  const reject = (error) => ({ ok: false, error });
  const accept = (value) => ({ ok: true, value });
  const clean = (value, max) => String(value ?? '').slice(0, max * 4).replace(/\s+/g, ' ').trim().slice(0, max);
  const conceal = '[hidden],[inert],[aria-hidden="true"],script,style,noscript,template,svg,canvas,textarea,input,select,option,[contenteditable]:not([contenteditable="false"]),[data-private],[data-sensitive]';
  function visible(element) {
    if (!element || !element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"],[data-private],[data-sensitive]')) return false;
    // display:contents の親があっても表示された本文は読めるようにする。
    return typeof element.checkVisibility === 'function'
      ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })
      : Boolean(element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
  }
  function textOf(root, max, budget) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let result = '';
    for (let node = walker.nextNode(); node && budget-- > 0 && result.length < max; node = walker.nextNode()) {
      const element = node.parentElement;
      const value = clean(node.nodeValue, max - result.length);
      if (!value || element?.closest(conceal)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (visible(element) && range.getClientRects().length) result += `${result ? ' ' : ''}${value}`;
    }
    return result.slice(0, max);
  }
  function metadata(element) {
    if (!visible(element) || element.closest('[aria-disabled="true"]')) return null;
    if (element instanceof HTMLTextAreaElement) {
      if (element.disabled || element.readOnly || element.matches(':disabled')) return null;
      const label = clean(element.getAttribute('aria-label') || [...(element.labels ?? [])].map((item) => textOf(item, 80, 80)).join(' ') || element.placeholder, 100);
      const fieldHints = `${label} ${element.name} ${element.id} ${element.placeholder} ${element.getAttribute('aria-label') ?? ''}`;
      const autocompletion = element.getAttribute('autocomplete') ?? element.form?.getAttribute('autocomplete') ?? '';
      if (!label || !['', 'off'].includes(autocompletion.trim().toLowerCase()) || /pass(?:word|code|phrase)?|secret|token|credential|\botp\b|\bpin\b|\b(?:2fa|mfa|cvv|cvc)\b|verification|auth(?:entication)?|credit|card|security.?code|recovery|パスワード|認証|暗証|秘密|クレジット|セキュリティ|確認コード/i.test(fieldHints)) return null;
      return { kind: 'fill', label, destination: element.form };
    }
    if (element.tagName === 'SUMMARY') {
      const details = element.parentElement;
      const label = textOf(element, 100, 80);
      if (!label || !(details instanceof HTMLDetailsElement) || details.querySelector('summary') !== element) return null;
      return { kind: 'click', label: `${details.open ? '閉じる' : '開く'}: ${label}`, destination: details };
    }
    if (element instanceof HTMLAnchorElement && element.hasAttribute('href') && !element.hasAttribute('download') && !element.hasAttribute('target')) {
      let url;
      let fragment;
      try {
        url = new URL(element.href);
        fragment = decodeURIComponent(url.hash.slice(1));
      } catch { return null; }
      url.hash = '';
      const here = new URL(location.href);
      here.hash = '';
      if (!fragment || url.href !== here.href) return null;
      const destination = document.getElementById(fragment);
      const label = textOf(element, 100, 80);
      if (!destination || !visible(destination) || !label) return null;
      return { kind: 'click', label: `ページ内移動: ${label}`, destination };
    }
    return null;
  }

  if (!request || typeof request.shareId !== 'string') return reject('共有IDがありません。');
  const { action, shareId, expectedUrl, deadline } = request;
  const state = globalThis[key];
  if (action === 'clear') {
    if (state?.id === shareId) state.clear();
    return accept({});
  }
  if (window.top !== window || location.href !== expectedUrl || !['http:', 'https:'].includes(location.protocol)) {
    return reject('共有したページが変わりました。共有し直してください。');
  }
  if (action === 'init') {
    state?.clear();
    let marker, markerTimer;
    const mark = (deadline) => {
      if (marker?.isConnected) return;
      marker = document.createElement('div');
      marker.setAttribute('aria-hidden', 'true');
      marker.textContent = 'DSH 使用中';
      const style = { position: 'fixed', top: '10px', right: '10px', 'z-index': '2147483647', 'pointer-events': 'none', padding: '5px 10px', 'border-radius': '6px', background: '#f59b51', color: '#251404', font: 'bold 13px system-ui', 'box-shadow': '0 1px 6px #0004' };
      for (const [property, value] of Object.entries(style)) marker.style.setProperty(property, value, 'important');
      document.documentElement.append(marker);
      markerTimer = setTimeout(() => marker?.remove(), Math.max(0, deadline - Date.now()));
    };
    const clear = () => {
      if (globalThis[key]?.id === shareId) delete globalThis[key];
      marker?.remove();
      clearTimeout(markerTimer);
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('hashchange', clear);
      window.removeEventListener('popstate', clear);
      window.navigation?.removeEventListener('currententrychange', clear);
    };
    globalThis[key] = { id: shareId, elements: new Map(), clear, mark, until: Date.now() + 15 * 60 * 1000 };
    window.addEventListener('pagehide', clear, { once: true });
    window.addEventListener('hashchange', clear, { once: true });
    window.addEventListener('popstate', clear, { once: true });
    window.navigation?.addEventListener('currententrychange', clear, { once: true });
    return accept({ url: location.href });
  }
  if (state?.id !== shareId || Date.now() >= state.until) return reject('ページの共有が終了しました。');
  if (!Number.isSafeInteger(deadline) || Date.now() >= deadline) return reject('操作の有効期限が切れました。');
  if (action === 'mark') { state.mark(Math.min(deadline, state.until)); return accept({}); }
  if (action === 'read') {
    state.elements.clear();
    const elements = [];
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let candidate = walker.nextNode(), visited = 0; candidate && visited++ < 5000 && elements.length < 30; candidate = walker.nextNode()) {
      if (!candidate.matches('textarea,summary,a[href*="#"]')) continue;
      const details = metadata(candidate);
      if (!details) continue;
      // crypto.randomUUID は非セキュアな閲覧元では使えない。
      const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (part) => part.toString(16).padStart(2, '0')).join('');
      state.elements.set(id, { element: candidate, ...details });
      elements.push({ id, kind: details.kind, label: details.label });
    }
    return accept({ title: clean(document.title, 200), pageText: textOf(document.body, 8000, 8000), elements });
  }
  if (action === 'scroll') {
    if (!['up', 'down'].includes(request.direction)) return reject('スクロール方向が不正です。');
    window.scrollBy({ top: innerHeight * (request.direction === 'up' ? -0.85 : 0.85), behavior: 'instant' });
    return accept({ status: 'scrolled' });
  }
  const target = state.elements.get(request.elementId);
  const live = target && metadata(target.element);
  const kind = action === 'preview' ? request.kind : action;
  if (!live || live.kind !== kind || live.label !== target.label || live.destination !== target.destination) {
    return reject('操作対象が変わりました。ページを読み直してください。');
  }
  if (action === 'preview') return accept({ label: live.label });
  if (live.label !== request.approvedLabel) return reject('承認時と操作対象が一致しません。');
  if (Date.now() >= deadline || Date.now() >= state.until) return reject('操作の有効期限が切れました。');
  if (action === 'click') {
    // 任意のクリックハンドラーを実行しない。文書内の表示操作に限る。
    if (live.destination instanceof HTMLDetailsElement && target.element.tagName === 'SUMMARY') {
      live.destination.open = !live.destination.open;
    } else {
      live.destination.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
    state.elements.delete(request.elementId);
    return accept({ status: 'clicked' });
  }
  if (action === 'fill') {
    if (typeof request.text !== 'string' || !request.text.length || request.text.length > 1000 || (target.element.maxLength >= 0 && request.text.length > target.element.maxLength)) {
      return reject('入力内容が空か入力欄の文字数上限を超えています。');
    }
    if (target.element.value) return reject('既存の入力を上書きしません。空欄を選んでください。');
    // input/change 等を合成せず、DOM上の下書きだけ更新する。自動保存・送信は呼ばない。
    target.element.value = request.text;
    state.elements.delete(request.elementId);
    return accept({ status: 'filled' });
  }
  return reject('この操作には対応していません。');
}
