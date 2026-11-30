'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const typeLabels = { imap: 'דואר', whatsapp: 'וואטסאפ', bending: 'כיפוף', cutting: 'חיתוך', mesh: 'רשת', pile: 'כלונס' };
  const formatLabels = { 'bvbs-2.0': 'BVBS 2.0', 'bvbs-3.0': 'BVBS 3.0', csv: 'CSV' };
  const refFields = {
    passwordRef: 'משתנה סיסמת דואר', accessTokenRef: 'משתנה אסימון גישה',
    verifyTokenRef: 'משתנה אסימון אימות', appSecretRef: 'משתנה סוד האפליקציה',
  };
  const displayUnit = window.IronBendDisplayUnits.formatIntakeUnit;
  let editing = null;
  let deletion = null;

  function el(tag, ...children) {
    const node = document.createElement(tag);
    node.append(...children);
    return node;
  }

  function isolated(value) {
    const node = el('bdi', String(value ?? ''));
    node.dir = 'ltr';
    return node;
  }

  function status(text) {
    $('settings-status').hidden = !text;
    $('settings-status').textContent = text;
  }

  async function request(path = '', method = 'GET', data) {
    const response = await fetch('/api/intake/configuration' + path, {
      method, ...(data === undefined ? {} : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(response.status === 403 ? 'המסך זמין למנהל מערכת בלבד' : payload.error || 'הפעולה נכשלה');
    return payload;
  }

  function describe(kind, item) {
    if (kind === 'machines') {
      return el('p', typeLabels[item.type], ' · ', isolated(formatLabels[item.format]), ' · ',
        isolated(item.minDiameter + '–' + item.maxDiameter + ' ' + displayUnit('mm')), ' · אורך מרבי ',
        isolated(item.maxLengthMm + ' ' + displayUnit('mm')));
    }
    if (item.type === 'imap') {
      return el('p', typeLabels.imap, ' · ', isolated(item.user), ' · ', isolated(item.host + ':' + item.port), ' · ', isolated(item.folder));
    }
    return el('p', typeLabels.whatsapp, ' · ', isolated(item.number), ' · ', isolated(item.phoneId));
  }

  function button(label, handler) {
    const node = el('button', label);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function showList(id, kind, items) {
    const list = $(id);
    if (!items.length) {
      list.replaceChildren(el('li', kind === 'machines' ? 'לא הוגדרו מכונות לניתוב קליטה.' : 'לא הוגדרו ערוצי קליטה.'));
      list.firstChild.className = 'review-empty';
      return;
    }
    list.replaceChildren(...items.map(item => {
      const badge = el('span', item.enabled ? 'פעיל' : 'מושבת');
      badge.className = 'settings-state';
      const details = el('div', el('strong', el('bdi', item.name)), badge, describe(kind, item));
      const actions = el('div', button('ערוך', () => open(kind, item)));
      actions.className = 'settings-entry-actions';
      if (kind === 'channels') actions.append(button('מחק', () => startDelete(item)));
      const row = el('li', details, actions);
      row.className = 'settings-entry';
      return row;
    }));
  }

  async function refresh() {
    try {
      const result = await request();
      showList('channel-list', 'channels', result.channels);
      showList('machine-list', 'machines', result.machines);
      $('settings-content').hidden = false;
      status('');
    } catch (error) {
      $('settings-content').hidden = true;
      status(error.message);
    }
  }

  function input(name, label, value, type = 'text', options = {}) {
    const node = el('input');
    node.name = name;
    node.type = type;
    node.dir = type === 'checkbox' ? 'rtl' : 'ltr';
    if (type === 'checkbox') node.checked = Boolean(value);
    else node.value = value ?? '';
    Object.assign(node, options);
    const container = el('label', label, ' ', node);
    if (type === 'checkbox') container.className = 'filter-label settings-wide';
    return container;
  }

  function select(name, label, values, selected) {
    const field = el('select', ...Object.entries(values).map(([id, label]) => {
      const option = el('option', label);
      option.value = id;
      option.selected = selected === id;
      return option;
    }));
    field.name = name;
    return el('label', label, field);
  }

  function channelFields(container, kind, item) {
    const references = kind === 'imap' ? ['passwordRef'] : ['accessTokenRef', 'verifyTokenRef', 'appSecretRef'];
    const connection = kind === 'imap' ? [
      input('host', 'שרת דואר', item?.host, 'text', { required: true, maxLength: 253 }),
      input('port', 'פורט', item?.port ?? 993, 'number', { required: true, min: 1, max: 65535 }),
      input('user', 'משתמש דואר', item?.user, 'text', { required: true, maxLength: 254 }),
      input('folder', 'תיקייה', item?.folder ?? 'INBOX', 'text', { required: true, maxLength: 180 }),
    ] : [
      input('number', 'מספר בינלאומי', item?.number, 'tel', { required: true, maxLength: 16 }),
      input('phoneId', 'מזהה מספר אצל ספק הערוץ', item?.phoneId, 'text', { required: true, maxLength: 32 }),
    ];
    const help = el('p', 'בשדות הסוד מזינים שם של משתנה סביבה שהוגדר לפרטי הערוץ. ',
      item ? 'השארת שדה ריק שומרת את ההפניה הקיימת.' : 'אפשר להשתמש במשתנה ייעודי המתחיל ב־',
      item ? '' : isolated('INTAKE_CHANNEL_'));
    help.className = 'settings-ref-help';
    container.replaceChildren(...connection, help, ...references.map(name =>
      input(name, refFields[name], '', 'text', { required: !item, maxLength: 80, autocomplete: 'off' })));
  }

  function open(kind, item = null) {
    editing = { kind, item };
    $('settings-dialog-title').textContent = kind === 'channels'
      ? (item ? 'עריכת ערוץ קליטה' : 'ערוץ קליטה חדש') : (item ? 'עריכת מכונה' : 'מכונה חדשה');
    const fields = $('settings-fields');
    const name = input('name', 'שם תצוגה', item?.name, 'text', { required: true, maxLength: kind === 'channels' ? 120 : 80, dir: 'auto' });
    const enabled = input('enabled', kind === 'channels' ? 'ערוץ פעיל' : 'מכונה פעילה', item?.enabled ?? true, 'checkbox');
    if (kind === 'channels') {
      const type = select('type', 'סוג ערוץ', { imap: 'דואר', whatsapp: 'וואטסאפ' }, item?.type ?? 'imap');
      const picker = type.querySelector('select');
      picker.disabled = Boolean(item);
      const connection = el('div');
      connection.style.display = 'contents';
      channelFields(connection, picker.value, item);
      picker.addEventListener('change', () => channelFields(connection, picker.value, item));
      fields.replaceChildren(name, type, connection, enabled);
    } else {
      const unit = ' (' + displayUnit('mm') + ')';
      fields.replaceChildren(name,
        select('type', 'סוג מכונה', { bending: 'כיפוף', cutting: 'חיתוך', mesh: 'רשת', pile: 'כלונס' }, item?.type ?? 'bending'),
        input('minDiameter', 'קוטר מזערי' + unit, item?.minDiameter, 'number', { required: true, min: 0, step: 'any' }),
        input('maxDiameter', 'קוטר מרבי' + unit, item?.maxDiameter, 'number', { required: true, min: 0, step: 'any' }),
        input('maxLengthMm', 'אורך מרבי' + unit, item?.maxLengthMm, 'number', { required: true, min: 1 }),
        select('format', 'פורמט ייצוא', formatLabels, item?.format ?? ''),
        enabled);
    }
    $('settings-error').hidden = true;
    $('settings-dialog').showModal();
  }

  function startDelete(item) {
    deletion = item;
    $('delete-message').replaceChildren('למחוק את הערוץ ', el('bdi', item.name), '? רשומות שכבר נקלטו יישארו ביומן.');
    $('delete-dialog').showModal();
  }

  $('add-channel').addEventListener('click', () => open('channels'));
  $('add-machine').addEventListener('click', () => open('machines'));
  $('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
  $('delete-cancel').addEventListener('click', () => $('delete-dialog').close());
  $('settings-form').addEventListener('submit', async event => {
    event.preventDefault();
    const { kind, item } = editing;
    const fields = event.currentTarget.elements;
    const data = Object.fromEntries(new FormData(event.currentTarget));
    data.type = fields.type.value;
    data.enabled = fields.enabled.checked;
    $('settings-save').disabled = true;
    $('settings-error').hidden = true;
    try {
      await request('/' + kind + (item ? '/' + item.id : ''), item ? 'PATCH' : 'POST', data);
      $('settings-dialog').close();
      await refresh();
    } catch (error) {
      $('settings-error').textContent = error.message;
      $('settings-error').hidden = false;
    } finally { $('settings-save').disabled = false; }
  });
  $('delete-form').addEventListener('submit', async event => {
    event.preventDefault();
    $('delete-confirm').disabled = true;
    try {
      await request('/channels/' + deletion.id, 'DELETE');
      $('delete-dialog').close();
      await refresh();
    } catch (error) {
      $('delete-dialog').close();
      status(error.message);
    } finally { $('delete-confirm').disabled = false; }
  });
  void refresh();
})();
