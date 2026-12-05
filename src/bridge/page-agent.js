// chrome.scripting が関数をシリアライズするため、処理と定数は関数内に置く。
export async function pageAction(request) {
  const key = '__shirafukaBrowserShareV1';
  const reject = (error) => ({ ok: false, error });
  const accept = (value) => ({ ok: true, value });
  const clean = (value, max) => String(value ?? '').slice(0, max * 4).replace(/\s+/g, ' ').trim().slice(0, max);
  const conceal = '[hidden],[inert],[aria-hidden="true"],script,style,noscript,template,svg,canvas,textarea,input,select,option,[contenteditable]:not([contenteditable="false"]),[data-private],[data-sensitive]';
  function visible(element) {
    if (!element || !element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"],[data-private],[data-sensitive]')) return false;
    // display:contents の親があっても表示された本文は読めるようにする。
    return typeof element.checkVisibility === 'function'
      ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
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
  const forms = location.origin === 'https://docs.google.com' && /^\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?[A-Za-z0-9_-]+\/viewform\/?$/.test(location.pathname);
  const protectedField = /pass(?:word|code|phrase)?|secret|token|credential|\botp\b|\bpin\b|\b(?:2fa|mfa|cvv|cvc)\b|verification|auth(?:entication)?|credit|card|security.?code|recovery|パスワード|認証|暗証|秘密|クレジット|セキュリティ|確認コード/i;
  function questionHeading(question) {
    return textOf(question?.querySelector('[role="heading"], h2, h3'), 120, 100);
  }
  function sections(form) {
    return [...form.querySelectorAll('[role="listitem"], [role="heading"], h2, h3')].slice(0, 300)
      .filter(visible).map((item) => item.matches('[role="listitem"]') ? questionHeading(item) : textOf(item, 120, 100)).filter(Boolean).join('\n');
  }
  function metadata(element) {
    if (!visible(element) || element.closest('[aria-disabled="true"]')) return null;
    if (forms && element.matches('[role="radio"], [role="checkbox"]')) {
      const role = element.getAttribute('role');
      const group = element.closest(role === 'radio' ? '[role="radiogroup"]' : '[role="group"], [role="listitem"]');
      const question = group?.closest('[role="listitem"]');
      const selected = element.getAttribute('aria-checked');
      if (!question || !question.closest('form') || !visible(group) || !['true', 'false'].includes(selected) || element.closest('a,button,[role="button"]')) return null;
      const heading = textOf(question.querySelector('[role="heading"], h2, h3'), 80, 100);
      const option = clean(element.getAttribute('aria-label'), 70) || textOf(element, 70, 80);
      if (!heading || !option) return null;
      return { kind: 'click', label: `${heading} → ${option}（${selected === 'true' ? '選択済み' : '未選択'}）`, destination: group, choice: selected };
    }
    const question = forms ? element.closest('[role="listitem"]') : null;
    const heading = questionHeading(question);
    if (forms && question?.closest('form') && heading && !protectedField.test(heading) && !element.closest('a,button,[role="button"]')) {
      if (element.matches('[role="listbox"][aria-expanded="false"]')) {
        return { kind: 'click', label: `プルダウンを開く: ${heading}`, destination: element, dropdown: 'open' };
      }
      if (element.matches('[role="option"][aria-selected="false"]')) {
        const list = element.closest('[role="listbox"][aria-expanded="true"]');
        const option = clean(element.getAttribute('aria-label'), 65) || textOf(element, 65, 80);
        if (list && option) return { kind: 'click', label: `${heading} → ${option}`, destination: list, dropdown: 'option' };
      }
    }
    if (forms && element instanceof HTMLSelectElement && heading && element.form && !element.multiple && !element.matches(':disabled')) {
      if (protectedField.test(`${heading} ${element.name} ${element.id}`)) return null;
      const options = [...element.options].filter((option) => option.value && !option.disabled && !option.hidden && !option.closest('optgroup[disabled], optgroup[hidden]'));
      if (!options.length) return null;
      const names = clean(options.slice(0, 12).map((option) => option.label).join(' / '), 78);
      return { kind: 'fill', label: `プルダウン: ${heading.slice(0, 70)}（${names}）`, destination: question, select: true };
    }
    if (forms && element.matches('div[role="button"], span[role="button"], button[type="button"]') && !element.matches(':disabled') && !question && !element.closest('a')) {
      const form = element.closest('form');
      const name = textOf(element, 30, 50);
      if (form && ['次へ', '戻る', 'Next', 'Back'].includes(name) && (!element.getAttribute('aria-label') || element.getAttribute('aria-label') === name)) {
        return { kind: 'click', label: `フォームのセクション：${name}`, destination: form, section: true };
      }
    }
    const shortAnswer = forms && element instanceof HTMLInputElement && element.type === 'text' && element.form && heading;
    if (element instanceof HTMLTextAreaElement || shortAnswer) {
      if (element.disabled || element.readOnly || element.matches(':disabled')) return null;
      const label = clean(element.getAttribute('aria-label') || [...(element.labels ?? [])].map((item) => textOf(item, 80, 80)).join(' ') || element.placeholder, 100);
      const fieldHints = `${label} ${element.name} ${element.id} ${element.placeholder} ${element.getAttribute('aria-label') ?? ''}`;
      const autocompletion = element.getAttribute('autocomplete') ?? element.form?.getAttribute('autocomplete') ?? '';
      if ((!label && !heading) || !['', 'off'].includes(autocompletion.trim().toLowerCase()) || protectedField.test(`${heading} ${fieldHints}`)) return null;
      if (forms && (!question || !heading || !element.form || !question.closest('form'))) return null;
      return { kind: 'fill', label: forms ? heading : label, destination: forms ? question : element.form, formText: forms };
    }
    if (element.tagName === 'SUMMARY') {
      const details = element.parentElement;
      const label = textOf(element, 100, 80);
      if (!label || !(details instanceof HTMLDetailsElement) || details.querySelector('summary') !== element) return null;
      return { kind: 'click', label: `${details.open ? '閉じる' : '開く'}: ${label}`, destination: details };
    }
    if (element instanceof HTMLAnchorElement && element.hasAttribute('href') && !element.hasAttribute('download')) {
      // ClassroomのToDoと課題詳細だけを、イベントを発火させず別タブで開く。
      if (location.origin === 'https://classroom.google.com') {
        const url = new URL(element.href, location.href);
        const assignment = /^(?:\/u\/\d+)?\/c\/[A-Za-z0-9_-]+\/(?:a|sa)\/[A-Za-z0-9_-]+\/details\/?$/.test(url.pathname);
        const label = textOf(element, 100, 150) || clean(element.getAttribute('aria-label'), 100);
        const todo = /^to[ -]?do$/i.test(label) && /^(?:\/u\/\d+)?\/a\/not-turned-in(?:\/all)?\/?$/.test(url.pathname);
        if (url.origin === location.origin && !url.username && !url.password && (assignment || todo) && label) {
          const source = new URL(location.href);
          const accountValue = (value) => value && value.length <= 254 && /^(?:\d{1,3}|[A-Za-z0-9._+\-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/.test(value) ? value : null;
          const ownAccount = accountValue(url.searchParams.get('authuser'));
          const sourceSlot = /^\/u\/(\d+)\//.exec(source.pathname)?.[1];
          const hasSlot = /^\/u\/\d+\//.test(url.pathname);
          // リンク側の指定を優先し、指定なしのときだけ元タブのアカウントを引き継ぐ。
          const account = ownAccount ?? (hasSlot ? null : accountValue(source.searchParams.get('authuser')));
          const pathname = !hasSlot && sourceSlot && account === null ? `/u/${sourceSlot}${url.pathname}` : url.pathname;
          const suffix = account === null ? '' : `?authuser=${encodeURIComponent(account)}`;
          return { kind: 'click', label: todo ? 'ToDoを開く' : `課題を開く: ${label}`, destination: `${url.origin}${pathname}${suffix}` };
        }
      }
      if (element.hasAttribute('target')) return null;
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
    let marker, markerTimer, icon, titleObserver;
    // タブ欄で見分けられるよう、共有中はタイトルの頭に印を付ける。ページ側の変更にも付け直す。
    const TITLE_MARK = '🟠DSH | ';
    const markTitle = () => {
      if (!document.title.startsWith(TITLE_MARK)) document.title = TITLE_MARK + document.title;
    };
    const unmarkTitle = () => {
      titleObserver?.disconnect();
      titleObserver = null;
      if (document.title.startsWith(TITLE_MARK)) document.title = document.title.slice(TITLE_MARK.length);
    };
    const removeMark = () => {
      icon?.remove();
      marker?.remove();
      unmarkTitle();
    };
    const mark = (deadline) => {
      if (marker?.isConnected) return;
      marker = document.createElement('div');
      marker.setAttribute('aria-hidden', 'true');
      marker.textContent = 'DSH 使用中';
      const style = { position: 'fixed', top: '10px', right: '10px', 'z-index': '2147483647', 'pointer-events': 'none', padding: '5px 10px', 'border-radius': '6px', background: '#f59b51', color: '#251404', font: 'bold 13px system-ui', 'box-shadow': '0 1px 6px #0004' };
      for (const [property, value] of Object.entries(style)) marker.style.setProperty(property, value, 'important');
      document.documentElement.append(marker);
      if (document.head) {
        icon = document.createElement('link');
        icon.rel = 'icon';
        icon.type = 'image/svg+xml';
        icon.href = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect x="1" y="1" width="30" height="30" rx="7" fill="#f59b51"/><path d="M8 8h6a8 8 0 0 1 0 16H8zm4 4v8h2a4 4 0 0 0 0-8z" fill="#251404"/><circle cx="25" cy="9" r="3" fill="#251404"/></svg>')}`;
        document.head.append(icon);
      }
      markTitle();
      titleObserver = new MutationObserver(() => { if (marker?.isConnected) markTitle(); });
      titleObserver.observe(document.head ?? document.documentElement, { subtree: true, childList: true, characterData: true });
      markerTimer = setTimeout(removeMark, Math.max(0, deadline - Date.now()));
    };
    const clear = () => {
      if (globalThis[key]?.id === shareId) delete globalThis[key];
      removeMark();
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
    const classroom = location.origin === 'https://classroom.google.com';
    const selector = classroom ? 'textarea,summary,a[href]' : forms ? 'textarea,input,select,button,summary,a[href*="#"],[role="radio"],[role="checkbox"],[role="button"],[role="listbox"],[role="option"]' : 'textarea,summary,a[href*="#"]';
    for (let candidate = walker.nextNode(), visited = 0; candidate && visited++ < (classroom || forms ? 25000 : 5000) && elements.length < 30; candidate = walker.nextNode()) {
      if (!candidate.matches(selector)) continue;
      const details = metadata(candidate);
      if (!details) continue;
      // crypto.randomUUID は非セキュアな閲覧元では使えない。
      const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (part) => part.toString(16).padStart(2, '0')).join('');
      state.elements.set(id, { element: candidate, ...details });
      // アカウント指定や追跡パラメータはクリック時だけ使い、読み取り結果には含めない。
      const url = typeof details.destination === 'string' ? details.destination.split('?')[0] : '';
      elements.push({ id, kind: details.kind, label: details.label, ...(url ? { url } : {}) });
    }
    return accept({ title: clean(document.title.replace(/^🟠DSH \| /u, ''), 200), pageText: textOf(document.body, 8000, 8000), elements });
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
    if (live.dropdown) {
      const element = target.element;
      state.elements.clear();
      element.click();
      const until = Math.min(deadline, Date.now() + 750);
      do {
        if (globalThis[key] !== state || location.href !== expectedUrl || !element.isConnected) break;
        const confirmed = live.dropdown === 'open' ? element.getAttribute('aria-expanded') === 'true' : element.getAttribute('aria-selected') === 'true';
        if (confirmed) return accept({ status: 'clicked' });
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < until);
      return reject('プルダウンの状態を確認できません。読み直すまで再操作しないでください。');
    }
    if (live.section) {
      const before = sections(live.destination);
      if (!before) return reject('移動前のセクションを確認できません。');
      state.elements.clear();
      // Google Forms の「次へ」「戻る」に限定。送信コントロールは候補にしない。
      target.element.click();
      const until = Math.min(deadline, Date.now() + 1500);
      do {
        if (globalThis[key] !== state || location.href !== expectedUrl) break;
        const after = sections(live.destination);
        if (after && before !== after) return accept({ status: 'clicked' });
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < until);
      return reject('セクションの移動を確認できません。必須欄やエラーを読み直してください。');
    }
    if (live.choice !== undefined) {
      const element = target.element;
      if (element.getAttribute('role') === 'radio' && live.choice === 'true') return accept({ status: 'clicked' });
      const expected = live.choice === 'true' ? 'false' : 'true';
      state.elements.delete(request.elementId);
      element.click();
      const until = Math.min(deadline, Date.now() + 750);
      do {
        if (globalThis[key] !== state || location.href !== expectedUrl || !element.isConnected) break;
        if (element.getAttribute('aria-checked') === expected) return accept({ status: 'clicked' });
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < until);
      return reject('選択状態を確認できません。読み直すまで再操作しないでください。');
    }
    // 一般のボタンはクリックせず、表示操作と対応済みの課題リンクだけを扱う。
    if (typeof live.destination === 'string') {
      state.elements.delete(request.elementId);
      return accept({ classroomAssignmentUrl: live.destination });
    }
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
    const field = target.element;
    if (live.select) {
      const options = [...field.options].filter((option) => !!option.value && !option.disabled && !option.hidden && !option.closest('optgroup[disabled], optgroup[hidden]') && option.label === request.text);
      if (options.length !== 1) return reject('選択肢名が見つからないか、同じ名前が複数あります。');
      if (field.value && field.selectedOptions[0] !== options[0]) return reject('選択済みの回答を上書きしません。');
      field.selectedIndex = options[0].index;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      state.elements.delete(request.elementId);
      return field.isConnected && field.selectedOptions[0] === options[0] ? accept({ status: 'filled' }) : reject('選択内容を確認できません。');
    }
    if (field.value) return reject('既存の入力を上書きしません。空欄を選んでください。');
    if (field instanceof HTMLInputElement && /[\r\n]/.test(request.text)) return reject('短文欄に改行は使えません。');
    // Google Forms の回答欄だけ更新イベントを伝える。フォームは送信しない。
    field.value = request.text;
    if (live.formText) {
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    state.elements.delete(request.elementId);
    return field.isConnected && field.value === request.text.replace(/\r\n?/g, '\n') ? accept({ status: 'filled' }) : reject('入力値を確認できません。');
  }
  return reject('この操作には対応していません。');
}
