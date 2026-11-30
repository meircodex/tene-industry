'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const unit = window.IronBendDisplayUnits.formatIntakeUnit;
  const formatNumber = window.IronBendDisplayUnits.formatNumber;
  const $dialog = $('edit-dialog');
  const $form = $('edit-form');
  const $inbox = $('inbox-list');
  const $rows = $('line-items');
  const $message = $('review-message');
  const $source = $('source-body');
  const $evidence = $('source-evidence');
  const $viewport = $('source-viewport');
  const $scrollFrame = $('line-scroll-frame');
  const $scroll = $scrollFrame.querySelector('.line-scroll');
  const labels = {
    mark: 'סימון', diameter: 'קוטר', shapeCode: 'קוד צורה', sides: 'מידות',
    angles: 'זוויות', quantity: 'כמות', lengthMm: 'אורך', acceptCalculatedWeight: 'אישור המשקל המחושב',
    preferredMachineId: 'מכונה', grade: 'דרגת פלדה', pinDiameterMm: 'קוטר פין', outerDimensions: 'מידות חיצוניות',
  };
  const formatLabels = { 'bvbs-2.0': 'BVBS 2.0 (.abs)', 'bvbs-3.0': 'BVBS 3.0 (.abs)', csv: 'CSV (.csv)' };
  const statuses = { pending_review: 'ממתינה לבדיקה', approved: 'אושרה', rejected: 'נדחתה' };
  const dateFormat = new Intl.DateTimeFormat('he-IL', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Jerusalem',
  });
  let inbox = [];
  let current = null;
  let selectedId = null;
  let selectedLine = null;
  let edit = null;
  let busy = false;
  let pdf = null;
  let sourceRun = 0;
  let pageRun = 0;
  let lastRequest = 0;
  let inboxRun = 0;
  let initialRequestedId = new URLSearchParams(location.search).get('id');

  function element(tag, ...contents) {
    const node = document.createElement(tag);
    node.append(...contents.filter(content => content !== null && content !== undefined));
    return node;
  }

  function ltr(value) {
    const node = element('bdi', value == null || value === '' ? '—' : String(value));
    node.dir = 'ltr';
    return node;
  }

  function mixed(node, value) {
    for (const part of String(value || '').split(/([\p{Script=Latin}\p{Decimal_Number}][\p{Script=Latin}\p{Decimal_Number}._@:/+%=-]*)/gu)) {
      if (!part) continue;
      node.append(/^[\p{Script=Latin}\p{Decimal_Number}]/u.test(part) ? ltr(part) : part);
    }
    return node;
  }

  function measure(value, unitKey, digits = 0) {
    if (value === null || value === undefined) return ltr(null);
    return ltr(`${formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 2) })} ${unit(unitKey)}`);
  }

  function dateText(value) {
    if (!value) return '—';
    const text = String(value);
    const date = new Date(/^\d{4}-\d\d-\d\d /.test(text) ? text.replace(' ', 'T') + 'Z' : text);
    return Number.isNaN(date.getTime()) ? text : dateFormat.format(date);
  }

  function message(text = '') {
    $message.hidden = !text;
    $message.replaceChildren();
    mixed($message, text);
  }

  async function request(path, body) {
    const response = await fetch('/api/intake/' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'לא ניתן להשלים את הפעולה');
    return data;
  }

  function sourceLabel(entry) {
    if (entry.source === 'email') return 'מייל';
    if (entry.source?.startsWith('whatsapp')) return 'וואטסאפ';
    if (entry.original_mime === 'application/pdf') return ltr('PDF');
    if (entry.original_mime?.startsWith('image/') || entry.source === 'ocr') return 'סריקה או צילום';
    return 'קליטה ידנית';
  }

  function renderInbox() {
    const entries = inbox.map(entry => {
      const title = element('span');
      title.className = 'inbox-title';
      if (entry.original_filename) title.append(ltr(entry.original_filename));
      else if (entry.subject) mixed(title, entry.subject);
      else title.append(sourceLabel(entry), ' ', ltr(entry.id));
      const origin = element('span', sourceLabel(entry), ' · ', entry.revised ? 'טיוטת גרסה חדשה'
        : statuses[entry.status] || 'ממתינה לבדיקה');
      origin.className = 'inbox-entry-meta';
      const time = element('span', entry.sender ? ltr(entry.sender) : null, entry.sender ? ' · ' : '', ltr(dateText(entry.created_at)));
      time.className = 'inbox-entry-meta';
      const button = element('button', title, origin, time);
      button.type = 'button';
      button.setAttribute('aria-current', String(String(entry.id) === selectedId));
      button.addEventListener('click', () => loadDocument(String(entry.id)));
      return button;
    });
    const empty = element('p', 'אין קליטות להצגה.');
    empty.className = 'review-empty';
    $inbox.replaceChildren(...(entries.length ? entries : [empty]));
  }

  async function refreshInbox({ keepMessage = false } = {}) {
    const run = ++inboxRun;
    if (!keepMessage) message();
    try {
      const loaded = await request('review-documents');
      if (run !== inboxRun) return;
      inbox = loaded;
      const id = selectedId || initialRequestedId || (inbox[0] && String(inbox[0].id));
      initialRequestedId = null;
      renderInbox();
      if (id) await loadDocument(id, { keepMessage });
    } catch (error) {
      if (run === inboxRun) message(error.message);
    }
  }

  async function loadDocument(id, { keepMessage = false } = {}) {
    const run = ++lastRequest;
    if (!keepMessage) message();
    if (id !== selectedId) selectedLine = null;
    selectedId = id;
    current = null;
    renderInbox();
    renderDocument();
    try {
      const loaded = await request(encodeURIComponent(id) + '/review-document');
      if (run !== lastRequest) return;
      current = loaded;
      renderDocument();
    } catch (error) {
      if (run === lastRequest) message(error.message);
    }
  }

  function renderDocument() {
    const meta = $('document-meta');
    meta.replaceChildren();
    if (current) {
      if (current.customerName) meta.append(mixed(element('span'), current.customerName));
      if (current.sender) meta.append(ltr(current.sender));
      if (current.source.createdAt) meta.append(ltr(dateText(current.source.createdAt)));
      meta.append(element('span', 'גרסה ', ltr(current.version), ' · ',
        current.locked ? 'נעולה' : current.status === 'rejected' ? 'נדחתה' : 'טיוטה'));
    }
    renderRows();
    renderJournal();
    renderSource();
    updateActions();
  }

  function renderRows() {
    const all = current?.rows || [];
    const rows = $('only-problems').checked ? all.filter(row => row.issues.length) : all;
    const lineNodes = rows.map(row => {
      const mark = element('button', ltr(row.mark));
      mark.className = 'row-mark';
      mark.type = 'button';
      mark.setAttribute('aria-pressed', String(row.index === selectedLine));
      mark.addEventListener('click', event => {
        event.stopPropagation();
        selectLine(row.index);
      });
      const shape = element('td', ltr(row.shapeCode));
      if (row.geometryValid) {
        const thumb = element('div');
        thumb.className = 'shape-thumb';
        thumb.setAttribute('aria-hidden', 'true');
        window.IronBendShapes.render2D(thumb, row.sides, row.angles, {
          width: 51, height: 30, padding: 4, strokeWidth: 2, color: 'var(--ib-ink-2)', bgColor: 'transparent',
        });
        shape.append(thumb);
      }
      const issues = element('ul', ...row.issues.map(issue => element('li', '⚠ ', issue)));
      issues.className = 'row-problems';
      const change = element('button', 'תקן');
      change.type = 'button';
      change.addEventListener('click', event => {
        event.stopPropagation();
        openEditor(row);
      });
      const status = element('td', row.issues.length ? issues : 'תקינה', element('div', current.status === 'rejected' ? null : change));
      status.className = 'row-status';
      const sizes = element('td', ...row.sides.map(side => element('div', measure(side, 'mm'))));
      sizes.className = 'row-values';
      if (!row.sides.length) sizes.append('—');
      const machine = element('td', row.machineName ? mixed(element('span'), row.machineName) : 'ללא שיוך');
      machine.className = 'row-machine';
      const markCell = element('td', mark);
      if (row.issues.length) {
        const warning = element('span', '⚠ בעיה');
        warning.className = 'row-alert';
        markCell.append(warning);
      }
      const tr = element('tr', markCell, element('td', measure(row.diameter, 'mm')), shape,
        sizes, element('td', ltr(row.quantity)), element('td', measure(row.lengthMm, 'mm')),
        element('td', measure(row.weightKg, 'kg', 2)), machine, status);
      tr.dataset.index = row.index;
      tr.toggleAttribute('data-selected', selectedLine === row.index);
      tr.toggleAttribute('data-problem', row.issues.length > 0);
      tr.addEventListener('click', () => selectLine(row.index));
      return tr;
    });
    $rows.replaceChildren(...lineNodes);
    $scrollFrame.hidden = !rows.length;
    $('line-empty').hidden = rows.length > 0;
    $('line-empty').textContent = !current ? 'בחרו קליטה כדי לראות את השורות שחולצו.'
      : all.length ? 'אין שורות בעייתיות.' : 'לא חולצו שורות מהקליטה הזו.';
    const totals = current?.totals || [];
    $('line-summary').replaceChildren(...(totals.length ? [
      element('strong', 'משקל לפי קוטר'),
      ...totals.map(total => {
        const item = element('span', measure(total.diameter, 'mm'), ' · ', measure(total.weightKg, 'kg', 2));
        item.className = 'summary-diameter';
        return item;
      }),
    ] : []));
    updateScrollHint();
  }

  function updateScrollHint() {
    const hidden = $scroll.scrollWidth - $scroll.clientWidth;
    const position = -$scroll.scrollLeft;
    $scrollFrame.toggleAttribute('data-hidden-left', hidden - position > 1);
    $scrollFrame.toggleAttribute('data-hidden-right', position > 1);
  }

  function selectedRef() {
    return current?.rows.find(row => row.index === selectedLine)?.sourceRef;
  }

  function selectLine(index) {
    selectedLine = index;
    for (const tr of $rows.rows) {
      const active = Number(tr.dataset.index) === index;
      tr.toggleAttribute('data-selected', active);
      tr.querySelector('.row-mark').setAttribute('aria-pressed', String(active));
    }
    const ref = selectedRef();
    if (pdf?.doc && ref?.bbox && Number.isSafeInteger(Number(ref.page)) && Number(ref.page) >= 1
      && Number(ref.page) <= pdf.doc.numPages && Number(ref.page) !== pdf.page) {
      void showPdfPage(Number(ref.page));
    } else {
      showEvidence(true);
    }
  }

  function showEvidence(reveal = false) {
    $source.querySelector('.source-mark')?.remove();
    $evidence.replaceChildren();
    if (selectedLine === null || !current) return;
    const ref = selectedRef();
    const sheet = $source.querySelector('.source-sheet');
    const { x0, y0, x1, y1 } = ref?.bbox || {};
    const width = Number(ref?.page_size?.width || sheet?.dataset.width);
    const height = Number(ref?.page_size?.height || sheet?.dataset.height);
    const page = Number(sheet?.dataset.page);
    if (width > 0 && height > 0 && Number(ref?.page) === page
      && [x0, y0, x1, y1].every(Number.isFinite)
      && x0 >= 0 && y0 >= 0 && x1 > x0 && y1 > y0 && x1 <= width && y1 <= height) {
      const mark = element('span');
      mark.className = 'source-mark';
      mark.setAttribute('aria-hidden', 'true');
      Object.assign(mark.style, {
        left: 100 * x0 / width + '%', top: 100 * y0 / height + '%',
        width: 100 * (x1 - x0) / width + '%', height: 100 * (y1 - y0) / height + '%',
      });
      sheet.append(mark);
      $evidence.append('האזור שסומן במסמך');
      if (reveal) {
        const markBounds = mark.getBoundingClientRect();
        const viewBounds = $viewport.getBoundingClientRect();
        if (markBounds.top < viewBounds.top || markBounds.bottom > viewBounds.bottom) {
          $viewport.scrollTop += markBounds.top - viewBounds.top - 12;
        }
      }
    } else {
      $evidence.append('ראיה טקסטואלית בלבד');
    }
    if (ref?.row_text) $evidence.append(' · ', ltr(ref.row_text));
  }

  function sourceSheet(content, { width, height, page }) {
    const sheet = element('div', content);
    sheet.className = 'source-sheet';
    Object.assign(sheet.dataset, { width, height, page });
    $source.replaceChildren(sheet);
    showEvidence(true);
  }

  function sourceText(text) {
    const body = mixed(element('p'), text);
    body.className = 'source-text';
    $source.replaceChildren(body);
    showEvidence();
  }

  async function renderSource() {
    const run = ++sourceRun;
    const previous = pdf;
    pdf = null;
    if (previous?.task) void previous.task.destroy().catch(() => {});
    $('source-navigation').hidden = true;
    $evidence.replaceChildren();
    $('source-filename').replaceChildren();
    if (!current) {
      sourceText('בחרו קליטה כדי לראות את מסמך המקור.');
      return;
    }
    const { dataUrl, filename, text } = current.source;
    if (filename) $('source-filename').append(ltr(filename));
    if (/^data:image\/(?:png|jpe?g|webp|gif|bmp);base64,[a-z0-9+/=]+$/i.test(dataUrl || '')) {
      sourceText('טוען את מסמך המקור…');
      const image = element('img');
      image.alt = 'מסמך המקור';
      image.onload = () => {
        if (run !== sourceRun) return;
        sourceSheet(image, { width: image.naturalWidth, height: image.naturalHeight, page: 1 });
      };
      image.onerror = () => { if (run === sourceRun) sourceText(text || 'תמונת המקור אינה זמינה.'); };
      image.src = dataUrl;
    } else if (/^data:application\/pdf;base64,[a-z0-9+/=]+$/i.test(dataUrl || '')) {
      sourceText('טוען את מסמך המקור…');
      try {
        const pdfjs = await import('/intake-pdf/pdf.mjs');
        if (run !== sourceRun) return;
        pdfjs.GlobalWorkerOptions.workerSrc = '/intake-pdf/pdf.worker.mjs';
        const data = Uint8Array.from(atob(dataUrl.split(',')[1]), char => char.charCodeAt(0));
        const task = pdfjs.getDocument({ data, isEvalSupported: false });
        const active = { task, page: 1 };
        pdf = active;
        active.doc = await task.promise;
        if (run !== sourceRun) return;
        const ref = selectedRef();
        const page = Number(ref?.page);
        await showPdfPage(ref?.bbox && Number.isSafeInteger(page) && page >= 1 && page <= active.doc.numPages ? page : 1);
      } catch {
        if (run === sourceRun) sourceText(text || 'מסמך המקור אינו זמין לתצוגה.');
      }
    } else {
      sourceText(text || 'מסמך המקור אינו זמין לתצוגה.');
    }
  }

  async function showPdfPage(number) {
    const active = pdf;
    const run = ++pageRun;
    try {
      const page = await active.doc.getPage(number);
      const units = page.getViewport({ scale: 1 });
      const display = page.getViewport({ scale: Math.min(2, 1200 / units.width) });
      const canvas = element('canvas');
      canvas.setAttribute('aria-label', 'עמוד ממסמך המקור');
      canvas.width = Math.ceil(display.width);
      canvas.height = Math.ceil(display.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: display }).promise;
      if (pdf !== active || run !== pageRun) return;
      active.page = number;
      $('source-navigation').hidden = active.doc.numPages <= 1;
      $('pdf-page-number').replaceChildren(ltr(number), ' מתוך ', ltr(active.doc.numPages));
      $('pdf-previous').disabled = number <= 1;
      $('pdf-next').disabled = number >= active.doc.numPages;
      sourceSheet(canvas, { width: units.width, height: units.height, page: number });
    } catch {
      if (pdf === active && run === pageRun) sourceText(current?.source.text || 'העמוד אינו זמין לתצוגה.');
    }
  }

  function journalValue(key, value) {
    if (['diameter', 'lengthMm', 'pinDiameterMm'].includes(key)) return measure(value, 'mm');
    if (key === 'sides') return element('span', ...value.flatMap((side, index) => [index ? ' / ' : '', measure(side, 'mm')]));
    if (key === 'acceptCalculatedWeight') return value ? 'אושר' : 'ממתין לבדיקה';
    if (key === 'outerDimensions') return value ? 'אושרו' : 'טרם אושרו';
    if (key === 'preferredMachineId' && value == null) return 'שיוך אוטומטי';
    return ltr(Array.isArray(value) ? value.join(', ') : value);
  }

  function renderJournal() {
    const edits = current?.journal || [];
    $('journal-empty').hidden = edits.length > 0;
    $('edit-history').replaceChildren(...edits.map(entry => {
      const header = mixed(element('strong'), entry.actor_name);
      const changes = element('div', ...Object.entries(entry.after).map(([key, value]) =>
        element('div', labels[key], ' · מקור ', journalValue(key, entry.before[key]), ' ← תיקון ', journalValue(key, value))));
      changes.className = 'edit-diff';
      return element('li', header, ' · ', ltr(dateText(entry.edited_at)), ' · גרסה ', ltr(entry.version),
        ' · שורה ', ltr(entry.item_index + 1), mixed(element('div'), entry.reason), changes);
    }));
  }

  function openEditor(row) {
    if (!current) return;
    selectLine(row.index);
    edit = { id: current.id, token: current.token, index: row.index };
    $('edit-title').replaceChildren(current.locked ? 'תיקון בגרסה חדשה · שורה ' : 'תיקון שורה ', ltr(row.mark));
    const picker = $form.elements.preferredMachineId;
    const options = [...(row.machineOptions || [])];
    if (row.preferredMachineId && !options.some(machine => machine.id === row.preferredMachineId)) {
      options.push({ id: row.preferredMachineId, name: 'השיוך הקודם אינו מתאים' });
    }
    picker.replaceChildren(new Option('שיוך אוטומטי', ''), ...options.map(machine => new Option(machine.name, machine.id)));
    for (const key of Object.keys(labels)) {
      const field = $form.elements.namedItem(key);
      if (field.type === 'checkbox') field.checked = row[key];
      else field.value = Array.isArray(row[key]) ? row[key].join(', ') : row[key] ?? '';
    }
    $('accept-weight').hidden = row.originalWeightKg === null;
    $form.elements.reason.value = '';
    $('edit-error').hidden = true;
    $dialog.showModal();
  }

  async function saveEdit(event) {
    event.preventDefault();
    const record = edit;
    const values = {};
    for (const key of Object.keys(labels)) {
      const field = $form.elements.namedItem(key);
      values[key] = field.type === 'checkbox' ? field.checked : field.value;
    }
    for (const key of ['sides', 'angles']) values[key] = values[key].trim() ? values[key].split(',').map(value => value.trim()) : [];
    $('edit-save').disabled = true;
    try {
      const updated = await request(encodeURIComponent(record.id) + '/review-document', {
        token: record.token, index: record.index, values, reason: $form.elements.reason.value,
      });
      if (selectedId === String(record.id)) {
        current = updated;
        if (updated.orderId && !updated.locked) {
          inbox = inbox.map(row => row.id === updated.id ? { ...row, revised: true } : row);
          renderInbox();
        }
        renderDocument();
      }
      $dialog.close();
      message('התיקון נשמר');
    } catch (error) {
      $('edit-error').hidden = false;
      $('edit-error').replaceChildren();
      mixed($('edit-error'), error.message);
    } finally {
      $('edit-save').disabled = false;
    }
  }

  function updateActions() {
    let help = 'בחרו קליטה כדי להתחיל את הבדיקה.';
    if (current?.status === 'rejected') help = 'הקליטה נדחתה.';
    else if (current?.orderId) help = current.locked
      ? 'הגרסה אושרה וננעלה. אפשר להדפיס את תגיות ההזמנה.'
      : 'הגרסה החדשה נשמרת כטיוטה. תגיות הייצור משויכות להזמנה שכבר אושרה.';
    else if (current && !current.rows.length) help = 'השליחה זמינה לאחר שיש לפחות שורה אחת שאפשר לאשר.';
    else if (current?.rows.some(row => row.issues.length)) help = 'יש לפתור את הבעיות בשורות לפני שליחה לייצור.';
    else if (current && !current.customerName) help = 'יש לשייך לקוח במסך הקליטה לפני שליחה לייצור.';
    else if (current && !current.canSendToProduction) help = 'שליחה לייצור זמינה לבעלי הרשאת מנהל.';
    else if (current) help = 'שליחה לייצור תיצור הזמנה ותנעל את הגרסה.';
    $('production-help').textContent = help;
    $('send-production').disabled = busy || !current || current.orderId || current.status === 'rejected'
      || !current.customerName || !current.canSendToProduction || !current.rows.length || current.rows.some(row => row.issues.length);
    $('print-labels').disabled = !current?.orderId;
  }

  $('only-problems').addEventListener('change', renderRows);
  $('refresh-inbox').addEventListener('click', () => refreshInbox());
  $('poll-email').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await request('email/poll', {});
      message(result.configured === false ? 'אין תיבות דואר פעילות.' : result.missing || result.failed
        ? 'בדיקת הדואר הסתיימה חלקית. יש לבדוק את הגדרות ערוצי הדואר.' : 'בדיקת הדואר הסתיימה.');
      await refreshInbox({ keepMessage: true });
    } catch (error) {
      message(error.message.includes('Email intake') ? 'בדיקת הדואר אינה זמינה כל עוד זיהוי המסמכים כבוי.' : error.message);
    } finally { button.disabled = false; }
  });
  $('pdf-previous').addEventListener('click', () => showPdfPage(pdf.page - 1));
  $('pdf-next').addEventListener('click', () => showPdfPage(pdf.page + 1));
  $('export-bvbs').addEventListener('click', () => {
    const groups = new Map((current?.rows || []).filter(row => row.machineName && row.machineFormat)
      .map(row => [row.machineId, row]));
    if (!groups.size) {
      message('אפשר לייצא לאחר ששורות הקליטה משויכות למכונה פעילה.');
      return;
    }
    $('export-machine').replaceChildren(...[...groups.values()].map(row => {
      const option = new Option(row.machineName + ' · ' + formatLabels[row.machineFormat], row.machineId);
      option.dir = 'auto';
      option.dataset.format = row.machineFormat;
      return option;
    }));
    $('export-error').hidden = true;
    $('export-dialog').showModal();
  });
  $('export-cancel').addEventListener('click', () => $('export-dialog').close());
  $('export-form').addEventListener('submit', async event => {
    event.preventDefault();
    const machine = $('export-machine').selectedOptions[0];
    const id = current.id;
    $('export-submit').disabled = true;
    try {
      const response = await fetch('/api/bvbs/intake/' + encodeURIComponent(id) + '/machines/' + encodeURIComponent(machine.value));
      if (!response.ok) throw new Error((await response.json()).error || 'ייצוא הקובץ נכשל');
      const url = URL.createObjectURL(await response.blob());
      const anchor = element('a');
      anchor.href = url;
      anchor.download = 'intake-' + id + '-machine-' + machine.value + (machine.dataset.format === 'csv' ? '.csv' : '.abs');
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      $('export-dialog').close();
    } catch (error) {
      $('export-error').hidden = false;
      $('export-error').replaceChildren();
      mixed($('export-error'), error.message);
    } finally { $('export-submit').disabled = false; }
  });
  $('print-labels').addEventListener('click', () => {
    if (current?.orderId) window.open('/order-print.html?id=' + encodeURIComponent(current.orderId) + '&kind=print-cards', '_blank', 'noopener');
  });
  $('send-production').addEventListener('click', async () => {
    if ($('send-production').disabled || !current) return;
    const document = current;
    busy = true;
    updateActions();
    try {
      await request(encodeURIComponent(document.id) + '/approve', { reviewToken: document.token });
      message('ההזמנה נוצרה והגרסה ננעלה.');
      await refreshInbox({ keepMessage: true });
    } catch (error) {
      message(error.message);
    } finally {
      busy = false;
      updateActions();
    }
  });
  $('edit-cancel').addEventListener('click', () => $dialog.close());
  $form.addEventListener('submit', saveEdit);
  $('length-unit').textContent = '(' + unit('mm') + ')';
  $('sides-unit').textContent = '(' + unit('mm') + ')';
  $('pin-unit').textContent = '(' + unit('mm') + ')';
  $scroll.addEventListener('scroll', updateScrollHint, { passive: true });
  const resize = new ResizeObserver(updateScrollHint);
  resize.observe($scroll);
  resize.observe($scroll.querySelector('table'));
  void refreshInbox();
})();
