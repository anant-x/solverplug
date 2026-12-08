/* SolverPlug content script: reads Google Forms / Microsoft Forms pages and fills in answers. */
(() => {
  if (window.__solverplugLoaded) return;
  window.__solverplugLoaded = true;

  const CONTINUE_KEY = 'solverplug:continue'; // survives a full page load when moving to the next page
  const SWEEP_KEY = 'solverplug:sweep'; // backsweep progress, survives full page loads (Google Forms)
  const RANKED_KEY = 'solverplug:ranked'; // ranking questions already done (Forms can't show that)
  const HISTORY_KEY = 'solverplug:history'; // answers given on earlier pages of this form, to keep them consistent
  const LAST_KEY = 'solverplug:last'; // the last question filled and its pictures, for "the previous question" on the next page
  const MAX_AUTO_PAGES = 40;
  const NO_TEXT = '(no text, the question is probably an image)';
  const TEXT_INPUT_TYPES = new Set(['text', 'number', 'url', 'search']);
  const CHOICE_SELECTOR =
    'input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"],[role="listbox"],[role="combobox"],[aria-haspopup="listbox"]';
  const CONTROL_SELECTOR = `${CHOICE_SELECTOR},[role="radiogroup"],[role="group"],[role="list"],input:not([type="hidden"]),textarea`;
  const NEXT_WORDS =
    /^(next|next page|continue|weiter|suivant|siguiente|avanti|próximo|próxima|proximo|volgende|nästa|neste|næste|dalej|další|ileri|tiếp|tiếp theo|berikutnya|seterusnya|次へ|다음|下一页|下一步|下一頁|далее|التالي|הבא|अगला)$/i;

  const BACK_WORDS =
    /^(back|previous|previous page|prev|zurück|retour|précédent|atrás|anterior|indietro|vorige|terug|tillbaka|tilbage|wstecz|zpět|geri|quay lại|kembali|sebelumnya|戻る|이전|上一页|上一步|上一頁|назад|السابق|הקודם|पिछला|पीछे)$/i;

  /* ================= small helpers ================= */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const all = (root, sel) => Array.from(root.querySelectorAll(sel));
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  async function waitFor(test, timeout, interval = 250) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (test()) return true;
      await sleep(interval);
    }
    return !!test();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  // Nearest ancestor (not el itself) matching sel that is inside root.
  function closestWithin(el, sel, root) {
    const found = el.parentElement && el.parentElement.closest(sel);
    return found && found !== root && root.contains(found) ? found : null;
  }

  function groupBy(elements, keyFn) {
    const map = new Map();
    for (const el of elements) {
      const key = keyFn(el);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(el);
    }
    return [...map.values()];
  }

  function pointerClick(el) {
    const r = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', pointer));
    el.dispatchEvent(new MouseEvent('mousedown', base));
    el.dispatchEvent(new PointerEvent('pointerup', pointer));
    el.dispatchEvent(new MouseEvent('mouseup', base));
    el.dispatchEvent(new MouseEvent('click', base));
  }

  function pressEscape(target) {
    const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    (target || document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', ev));
    (target || document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keyup', ev));
  }

  function findButtonByText(selector, re) {
    return all(document, selector).find((b) => isVisible(b) && re.test(clean(b.textContent)));
  }

  function textOfIds(ids) {
    return clean(
      String(ids || '')
        .split(/\s+/)
        .map((id) => (id && document.getElementById(id)?.textContent) || '')
        .join(' '),
    );
  }

  /* ================= matching answers to options ================= */

  function norm(s) {
    return String(s ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  // Index of the option that best matches the model's answer, or -1.
  function matchOption(answer, options) {
    if (answer == null || typeof answer === 'object') return -1;
    const a = String(answer).trim();
    if (!a) return -1;

    let i = options.indexOf(a);
    if (i >= 0) return i;
    const lower = a.toLowerCase();
    i = options.findIndex((o) => o.trim().toLowerCase() === lower);
    if (i >= 0) return i;
    // Numeric options must match the value exactly. Fuzzy text matching can
    // otherwise turn "15" into "5" or drop the sign on "-3".
    if (options.every(o => Number.isFinite(CostTables.number(o))) && !/^\(?[a-z][).:]?$/i.test(a)) {
      let value = CostTables.number(a);
      // "4 stars", "4/5", "4 out of 5", "4 - good" on a number scale
      if (!Number.isFinite(value)) value = CostTables.number(a.match(/^\s*(-?\d+(?:\.\d+)?)(?=\s*(?:\/|out of|of|stars?|hearts?|points?|-|–|=|\(|$))/i)?.[1]);
      const matches = options.map((o, index) => CostTables.number(o) === value ? index : -1).filter(i => i >= 0);
      return matches.length === 1 ? matches[0] : -1;
    }
    const na = norm(a);
    if (na) {
      i = options.findIndex((o) => norm(o) === na);
      if (i >= 0) return i;
    }

    // "B" / "b)" / "(c)"
    const letter = a.match(/^\(?([a-z])[).:]?$/i);
    if (letter) {
      const k = letter[1].toLowerCase().charCodeAt(0) - 97;
      if (k < options.length) return k;
    }
    // "B) photosynthesis"
    const stripped = norm(a.replace(/^\(?[a-z][).:]\s+/i, ''));
    if (stripped && stripped !== na) {
      i = options.findIndex((o) => norm(o) === stripped);
      if (i >= 0) return i;
    }

    // fuzzy: containment or word overlap
    const words = new Set(na.split(' ').filter(Boolean));
    let best = -1;
    let bestScore = 0;
    options.forEach((o, k) => {
      const no = norm(o);
      if (!no || !na) return;
      let score;
      if (no.includes(na) || na.includes(no)) {
        score = 0.5 + Math.min(no.length, na.length) / Math.max(no.length, na.length);
      } else {
        const ow = new Set(no.split(' '));
        const shared = [...words].filter((w) => ow.has(w)).length;
        score = shared / new Set([...words, ...ow]).size;
      }
      if (score > bestScore) {
        bestScore = score;
        best = k;
      }
    });
    return bestScore >= 0.5 ? best : -1;
  }

  function matchMany(answer, options) {
    if (answer == null) return [];
    if (!Array.isArray(answer)) {
      const whole = matchOption(answer, options);
      if (whole >= 0) return [whole];
      answer = String(answer).split(/\s*[,;\n]\s*/);
    }
    return [...new Set(answer.map((a) => matchOption(a, options)).filter((i) => i >= 0))];
  }

  // Grid answers come back as { row: column } (or an array in row order); returns one value per row.
  function perRow(answer, rowLabels) {
    const out = new Array(rowLabels.length);
    if (Array.isArray(answer)) {
      answer.slice(0, out.length).forEach((v, i) => (out[i] = v));
    } else if (answer && typeof answer === 'object') {
      for (const [key, value] of Object.entries(answer)) {
        const i = matchOption(key, rowLabels);
        if (i >= 0 && out[i] === undefined) out[i] = value;
      }
    }
    return out;
  }

  /* ================= choice + text primitives (native inputs or ARIA widgets) ================= */

  const isNative = (el) => el instanceof HTMLInputElement;
  const isOn = (el) => (isNative(el) ? el.checked : el.getAttribute('aria-checked') === 'true');

  async function setOn(el, want) {
    if (isOn(el) === want) return true;
    el.click();
    await sleep(80);
    if (isOn(el) === want) return true;
    if (!isNative(el) && el.getAttribute('aria-checked') === null) return true; // can't verify
    pointerClick(isNative(el) ? el.closest('label') || el : el);
    await sleep(80);
    return isOn(el) === want;
  }

  async function pickOne(choices, labels, answer) {
    const i = matchOption(answer, labels);
    if (i < 0) return null;
    return (await setOn(choices[i], true)) ? [labels[i]] : null;
  }

  async function pickMany(choices, labels, answer) {
    const picks = new Set(matchMany(answer, labels));
    if (!picks.size) return null;
    let ok = true;
    for (let i = 0; i < choices.length; i++) {
      const want = picks.has(i);
      if (isOn(choices[i]) !== want) ok = (await setOn(choices[i], want)) && ok;
    }
    return ok ? [...picks].sort((a, b) => a - b).map((i) => labels[i]) : null;
  }

  async function typeInto(el, answer) {
    if (typeof answer !== 'string' && typeof answer !== 'number') return false;
    const text = String(answer);
    if (!text.trim()) return false;

    el.focus({ preventScroll: true });
    if (typeof el.select === 'function') el.select();
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text); // behaves like real typing
    } catch {
      inserted = false;
    }
    if (!inserted || el.value !== text) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    return el.value === text;
  }

  /* ================= formulas and rich text ================= */

  // Things that draw a formula. Their plain text is empty or jumbled (MathJax, KaTeX, MathML), so they are
  // read separately and written out in a linear form like ∑_{i=1}^Q(P−MC_i).
  const MATH_SEL = [
    'math', 'mjx-container', '.MathJax', '.MathJax_Display', '.MathJax_SVG', '.MathJax_SVG_Display', '.MathJax_CHTML',
    '.MathJax_Preview', 'script[type^="math/"]', '.katex', '[role="math"]', '[data-latex]', '[data-tex]',
    '[data-equation]', '[data-formula]', 'img[alt]',
  ].join(',');
  const MATHJAX2_RENDERED = '.MathJax,.MathJax_Display,.MathJax_SVG,.MathJax_SVG_Display,.MathJax_CHTML,.MathJax_Preview';
  const outermost = (list) => list.filter((e) => !list.some((o) => o !== e && o.contains(e)));

  // Image alt text that is a formula (LaTeX or maths symbols), not a file name or "image".
  function mathAlt(alt) {
    const a = clean(alt);
    if (!a || a.length > 600 || /\.(png|jpe?g|gif|svg|webp|bmp)$/i.test(a)) return '';
    return /\\[a-z]+|[\^_{}=]|[∑∫√±×÷≤≥≠≈∞πθλμσΔ∂∏]/i.test(a) ? a : '';
  }

  const ACCENTS = { '¯': 'bar', '‾': 'bar', ˉ: 'bar', '―': 'bar', '^': 'hat', ˆ: 'hat', '~': 'tilde', '˜': 'tilde', '˙': 'dot', '→': 'vec', '⃗': 'vec' };

  // Presentation MathML -> linear text: msub -> x_i, munderover -> ∑_{i=1}^{n}, mfrac -> (a)/(b).
  function mathmlText(node) {
    if (!node) return '';
    const kids = [...node.children];
    const part = (n) => {
      const t = mathmlText(n);
      return t.length > 1 ? `{${t}}` : t;
    };
    const join = (list) => list.map(mathmlText).join('');
    switch (node.localName) {
      case 'annotation':
      case 'annotation-xml':
      case 'mphantom':
      case 'none':
      case 'mprescripts':
        return '';
      case 'semantics':
        return mathmlText(kids[0]);
      case 'mi':
      case 'mn':
      case 'mo':
      case 'ms':
        return clean(node.textContent);
      case 'mtext':
        return ` ${clean(node.textContent)} `;
      case 'mspace':
        return ' ';
      case 'msub':
      case 'munder':
        return `${mathmlText(kids[0])}_${part(kids[1])}`;
      case 'msup':
        return `${mathmlText(kids[0])}^${part(kids[1])}`;
      case 'mover': {
        const over = clean(kids[1]?.textContent);
        if (ACCENTS[over]) return `${ACCENTS[over]}(${mathmlText(kids[0])})`;
        return `${mathmlText(kids[0])}^${part(kids[1])}`;
      }
      case 'msubsup':
      case 'munderover':
        return `${mathmlText(kids[0])}_${part(kids[1])}^${part(kids[2])}`;
      case 'mfrac': {
        const [a, b] = [mathmlText(kids[0]), mathmlText(kids[1])];
        const wrap = (t) => (/^[\w.]+$/.test(t) ? t : `(${t})`);
        return `${wrap(a)}/${wrap(b)}`;
      }
      case 'msqrt':
        return `sqrt(${join(kids)})`;
      case 'mroot':
        return `root${part(kids[1])}(${mathmlText(kids[0])})`;
      case 'mfenced': {
        const open = node.getAttribute('open') ?? '(';
        const close = node.getAttribute('close') ?? ')';
        const sep = (node.getAttribute('separators') ?? ',').trim()[0] || ',';
        return `${open}${kids.map(mathmlText).join(sep)}${close}`;
      }
      case 'mtable':
        return kids.map((row) => [...row.children].map(mathmlText).join(' & ')).join(' ; ');
      default: // math, mrow, mstyle, mpadded, menclose, mtd, maction...
        return join(kids);
    }
  }

  // Linear text for one formula element, or '' when it has no readable text (then it's read from a screenshot).
  function mathText(el) {
    if (!el) return '';
    if (el.matches('img')) return mathAlt(el.getAttribute('alt'));
    if (el.matches('script')) return clean(el.textContent) ? `$${clean(el.textContent)}$` : '';
    for (const attr of ['data-latex', 'data-tex', 'data-equation', 'data-formula']) {
      const v = clean(el.getAttribute(attr));
      if (v) return `$${v}$`;
    }
    const tex = all(el, 'annotation,annotation-xml').find((a) => /tex/i.test(a.getAttribute('encoding') || ''));
    if (tex && clean(tex.textContent)) return `$${clean(tex.textContent)}$`;
    const script = el.querySelector('script[type^="math/"]');
    if (script && clean(script.textContent)) return `$${clean(script.textContent)}$`;
    const math = el.matches('math') ? el : el.querySelector('math');
    if (math) {
      const alt = clean(math.getAttribute('alttext'));
      if (alt) return alt;
      const t = clean(mathmlText(math));
      if (t) return t;
    }
    const label =
      clean(el.getAttribute('aria-label')) ||
      textOfIds(el.getAttribute('aria-labelledby')) ||
      clean(el.getAttribute('data-semantic-speech')) ||
      clean(el.querySelector('[data-semantic-speech]')?.getAttribute('data-semantic-speech'));
    if (label) return label;
    return clean(el.textContent);
  }

  // MathJax 2 draws a formula next to a <script type="math/tex"> holding its source: read the script only.
  const isMathJax2Drawing = (el) =>
    el.matches(MATHJAX2_RENDERED) && !!el.parentElement?.querySelector(':scope > script[type^="math/"]');

  // The text of an element with any formulas in it written out. `prune(copy)` removes parts first.
  function richText(el, prune) {
    if (!el) return '';
    const live = outermost(all(el, MATH_SEL));
    const copy = el.cloneNode(true);
    const copies = outermost(all(copy, MATH_SEL));
    copies.forEach((c, i) => {
      if (c.matches('img')) {
        const alt = mathAlt(c.getAttribute('alt'));
        if (alt) c.replaceWith(` ${alt} `);
        return; // other images are left for the image reader (OCR)
      }
      if (isMathJax2Drawing(c)) {
        c.remove();
        return;
      }
      const text = live[i] ? mathText(live[i]) : '';
      c.replaceWith(text ? ` ${text} ` : ' [formula] ');
    });
    if (typeof prune === 'function') prune(copy);
    else if (prune) all(copy, prune).forEach((e) => e.remove());
    all(copy, 'br,p,div,li,tr,td,th,h1,h2,h3,h4,h5,h6').forEach((e) => e.after(' ')); // keep lines apart
    return clean(copy.textContent);
  }

  // Formulas in an element that have no readable text, so they need a screenshot + OCR.
  const unreadFormulas = (root) =>
    outermost(all(root, MATH_SEL)).filter(
      (el) => !el.matches('img,script') && !isMathJax2Drawing(el) && !mathText(el) && isVisible(el),
    );

  /* ================= question builders ================= */

  function rowLabel(choice, index, item) {
    const row = closestWithin(choice, '[role="radiogroup"],[role="group"],[role="row"],tr', item);
    if (row) {
      const label = clean(row.getAttribute('aria-label')) || textOfIds(row.getAttribute('aria-labelledby'));
      if (label) return label;
      const cell = row.querySelector('th,[role="rowheader"],td');
      if (cell && clean(cell.textContent)) return clean(cell.textContent);
    }
    return `row ${index + 1}`;
  }

  function isOtherChoice(choice, label) {
    if (label === '__other_option__') return true;
    const box = choice.closest('label,[data-automation-id="choiceItem"]');
    return !!box && !!box.querySelector('input[type="text"],textarea');
  }

  // "option 2 [image 3]" -> "picture option 2", "Mitochondria [image 3]" -> "Mitochondria" for the on-page note
  const prettyLabel = (label) =>
    label
      .replace(/^option (\d+) \[image \d+\]$/, 'picture option $1')
      .replace(/\s*\[(formula, see )?image \d+\]/g, '')
      .trim() || label;

  // The words at the ends of a number scale ("Not likely" … "Extremely likely", NPS, linear scales). They sit
  // beside the numbers rather than in them, and they say which end is good.
  function scaleEnds(item, choices, labels) {
    if (labels.length < 3 || !labels.every((l) => /^-?\d+$/.test(l))) return '';
    let box = choices[0].parentElement;
    while (box && box !== item && !choices.every((c) => box.contains(c))) box = box.parentElement;
    if (!box) return '';
    const own = choices.map((c) => c.closest('label,[data-automation-id="choiceItem"]') || c);
    const read = (root) => {
      const words = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = clean(n.textContent);
        const el = n.parentElement;
        if (!t || labels.includes(t) || /^\*$/.test(t) || own.some((o) => o.contains(n)) || !isVisible(el)) continue;
        if (el.closest('.sp-answer-note,[role="alert"],[role="heading"],[data-automation-id="questionTitle"],script,style')) continue;
        if (words.at(-1) !== t) words.push(t);
      }
      return words;
    };
    let words = read(box);
    if (!words.length && box !== item && box.parentElement && box.parentElement !== item) words = read(box.parentElement);
    if (!words.length || words.length > 4) return '';
    if (words.length === 1) return `${words[0]} (one end of ${labels[0]} to ${labels.at(-1)})`;
    return `${labels[0]} = ${words[0]} … ${labels.at(-1)} = ${words.at(-1)}`;
  }

  // The text box that goes with an "Other:" choice.
  function otherBox(item, other) {
    const own = other.closest('label,[data-automation-id="choiceItem"]');
    return own?.querySelector('input[type="text"],textarea') ||
      all(item, 'input[type="text"],textarea').find((i) => isVisible(i) || i.closest('label,[data-automation-id="choiceItem"]'));
  }

  function choiceQuestion(base, multi, choices, labels, other = null) {
    const scale = multi ? '' : scaleEnds(base.item, choices, labels);
    return {
      ...base,
      ...(scale ? { scale } : {}),
      ...(other && !multi ? { other: true } : {}),
      type: multi ? 'checkboxes' : 'multiple_choice',
      options: labels,
      choices,
      labels, // same array as options; option-image OCR text gets added in place
      answered: choices.some(isOn) || (!!other && isOn(other)),
      async fill(answer) {
        const got = multi ? await pickMany(choices, labels, answer) : await pickOne(choices, labels, answer);
        if (got) return { ok: true, note: got.map(prettyLabel).join(', ') };
        // No option fits: put the answer in the Other box.
        if (other && !multi && typeof answer === 'string' && answer.trim()) {
          if (!isOn(other)) {
            pointerClick(other);
            await sleep(150);
            if (!isOn(other)) other.click();
            await sleep(150);
          }
          const box = otherBox(base.item, other);
          if (box && (await typeInto(box, answer.trim()))) return { ok: true, note: `Other: ${answer.trim()}` };
        }
        return { ok: false };
      },
    };
  }

  function gridQuestion(base, multi, rows) {
    return {
      ...base,
      type: multi ? 'checkbox_grid' : 'grid',
      rows: rows.map((r) => r.label),
      columns: rows[0].labels,
      answered: rows.every((r) => r.choices.some(isOn)),
      async fill(answer) {
        const values = perRow(answer, rows.map((r) => r.label));
        let ok = true;
        const notes = [];
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          const got = multi ? await pickMany(r.choices, r.labels, values[i]) : await pickOne(r.choices, r.labels, values[i]);
          if (got) notes.push(`${r.label} → ${got.join(', ')}`);
          else ok = false;
        }
        return { ok, note: notes.join(' · ') };
      },
    };
  }

  // Splits a question's radios/checkboxes into one question, or a grid when there are several groups.
  function groupedChoices(base, item, rawChoices, multi, labelOf) {
    const choices = rawChoices.filter((c) => !isOtherChoice(c, labelOf(c)));
    const other = rawChoices.find((c) => isOtherChoice(c, labelOf(c))) || null;
    if (!choices.length) return null;
    const groups = groupBy(choices, (c) => {
      if (!multi && isNative(c) && c.name) return `name:${c.name}`;
      return closestWithin(c, multi ? '[role="group"],[role="row"],tr' : '[role="radiogroup"],[role="row"],tr', item);
    });
    const labelsFor = (cs) => cs.map((c, i) => clean(labelOf(c)) || `option ${i + 1}`);
    if (groups.length > 1) {
      const rows = groups.map((cs, i) => ({ label: rowLabel(cs[0], i, item), choices: cs, labels: labelsFor(cs) }));
      return gridQuestion(base, multi, rows);
    }
    return choiceQuestion(base, multi, choices, labelsFor(choices), other);
  }

  // The error a form shows when a box only takes numbers ("The value must be a number", "Must be a number").
  const NUMBER_ERROR = /(must be|enter|should be|only) (a |an )?(valid )?(whole )?(number|numeric|integer)|not a (valid )?number|numbers? only/i;

  // A box that only takes a number: a number input, a numeric keyboard, or a hint that says so.
  function numberOnly(input) {
    if (input.type === 'number') return true;
    if (/numeric|decimal/i.test(input.getAttribute('inputmode') || '')) return true;
    const described = (input.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .map((id) => (id ? document.getElementById(id)?.textContent || '' : ''))
      .join(' ');
    return /\bnumber\b/i.test(`${input.placeholder || ''} ${input.getAttribute('aria-label') || ''} ${described}`);
  }

  // "20 dollars" -> "20", "$1,500" -> "1500", "-3.5%" -> "-3.5"
  function justNumber(answer) {
    const m = String(answer)
      .replace(/(\d),(?=\d{3}\b)/g, '$1')
      .match(/-?\d+(?:\.\d+)?/);
    return m ? m[0] : null;
  }

  function textQuestion(base, input, paragraph) {
    const numeric = !paragraph && numberOnly(input);
    return {
      ...base,
      type: paragraph ? 'paragraph' : numeric ? 'number' : 'short_text',
      answered: !!input.value.trim(),
      async fill(answer) {
        let text = answer;
        if (numeric && typeof answer !== 'number') text = justNumber(answer) ?? answer;
        const errorBefore = NUMBER_ERROR.test(base.item.innerText || '');
        let ok = await typeInto(input, text);
        if (ok && !paragraph && !errorBefore) {
          // the form rejected it and wants a number: type just the number instead
          await sleep(250);
          const number = justNumber(text);
          if (NUMBER_ERROR.test(base.item.innerText || '') && number !== null && number !== String(text)) ok = await typeInto(input, number);
        }
        return { ok };
      },
    };
  }

  // "2026-03-04", "4 March 2026", "3/4/2026" -> { y, m, d }. Forms want their own order, so the model always
  // answers in YYYY-MM-DD and this writes it the way the box shows.
  function parseDate(answer) {
    const s = String(answer ?? '').trim();
    const iso = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return { y: +iso[1], m: +iso[2], d: +iso[3] };
    const t = Date.parse(s);
    if (Number.isNaN(t)) return null;
    const d = new Date(t);
    return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
  }
  const formatDate = ({ y, m, d }, pattern) =>
    pattern.replace(/yyyy|yy|MM|M|dd|d/g, (t) => ({
      yyyy: String(y), yy: String(y).slice(-2), MM: String(m).padStart(2, '0'), M: String(m), dd: String(d).padStart(2, '0'), d: String(d),
    })[t]);

  function dateQuestion(base, input, pattern) {
    return {
      ...base,
      type: 'date',
      answered: !!input.value.trim(),
      async fill(answer) {
        const date = parseDate(answer);
        if (!date) return { ok: false };
        const text = formatDate(date, input.type === 'date' ? 'yyyy-MM-dd' : pattern);
        return (await typeInto(input, text)) ? { ok: true, note: text } : { ok: false };
      },
    };
  }

  // "14:30", "2:30 pm", "1:05:00" -> { h, m, s } on a 24-hour clock
  function parseTime(answer) {
    const t = String(answer ?? '').trim().toLowerCase().match(/(\d{1,2})(?:[:.h](\d{1,2}))?(?::(\d{1,2}))?\s*(a\.?m\.?|p\.?m\.?)?/);
    if (!t) return null;
    let h = +t[1];
    if (t[4]?.startsWith('p') && h < 12) h += 12;
    if (t[4]?.startsWith('a') && h === 12) h = 0;
    return { h, m: +(t[2] || 0), s: +(t[3] || 0) };
  }

  // Hour and minute boxes (and seconds for a duration), with an AM/PM menu on a 12-hour clock.
  function timeQuestion(base, boxes, ampm) {
    const duration = boxes.length >= 3;
    return {
      ...base,
      type: duration ? 'duration' : 'time',
      answered: boxes.some((b) => b.value.trim()),
      async fill(answer) {
        const t = parseTime(answer);
        if (!t) return { ok: false };
        const hour = ampm && !duration ? t.h % 12 || 12 : t.h;
        const parts = [String(hour), String(t.m).padStart(2, '0'), String(t.s).padStart(2, '0')];
        let ok = true;
        for (let i = 0; i < boxes.length && i < 3; i++) ok = (await typeInto(boxes[i], parts[i])) && ok;
        if (ampm && !duration) ok = (await ampm.fill(t.h >= 12 ? 'PM' : 'AM')).ok && ok;
        return { ok, note: parts.slice(0, boxes.length).join(':') + (ampm && !duration ? (t.h >= 12 ? ' pm' : ' am') : '') };
      },
    };
  }

  /* ================= Google Forms ================= */

  function headingText(heading) {
    if (!heading) return '';
    const text = richText(heading, (copy) =>
      all(copy, '*').forEach((el) => {
        if (el.textContent.trim() === '*') el.remove(); // required marker
      }),
    );
    return text.replace(/\s*\*$/, '');
  }

  // Text between a heading and the answer controls (question or form description).
  function textAfter(heading) {
    const parts = [];
    let el = heading && heading.parentElement && heading.parentElement.nextElementSibling;
    while (el && parts.length < 3) {
      if (el.matches(CONTROL_SELECTOR) || el.querySelector(CONTROL_SELECTOR)) break;
      if (!el.matches('[role="alert"]')) {
        const t = richText(el);
        if (t) parts.push(t);
      }
      el = el.nextElementSibling;
    }
    return parts.join(' ').slice(0, 600);
  }

  const googleLabel = (el) =>
    el.getAttribute('data-value') ??
    el.getAttribute('data-answer-value') ??
    el.getAttribute('aria-label') ??
    clean(el.textContent);

  function googleDropdown(base, listbox, options) {
    const selected = () => {
      const sel = listbox.querySelector('[role="option"][aria-selected="true"]');
      return sel ? sel.getAttribute('data-value') || '' : '';
    };
    const visibleOption = (value) => {
      const pick = (root) =>
        all(root, '[role="option"]').filter((o) => o.getAttribute('data-value') === value && isVisible(o)).pop();
      return pick(base.item) || pick(document);
    };
    return {
      ...base,
      type: 'dropdown',
      options,
      answered: !!selected(),
      async fill(answer) {
        const i = matchOption(answer, options);
        if (i < 0) return { ok: false };
        const value = options[i];
        if (selected() === value) return { ok: true, note: value };
        for (let attempt = 0; attempt < 2 && selected() !== value; attempt++) {
          if (listbox.getAttribute('aria-expanded') !== 'true') {
            if (attempt === 0) pointerClick(listbox);
            else listbox.click();
            await sleep(400);
          }
          const option = visibleOption(value);
          if (!option) continue;
          pointerClick(option);
          await sleep(400);
        }
        if (listbox.getAttribute('aria-expanded') === 'true') pressEscape(listbox);
        return selected() === value ? { ok: true, note: value } : { ok: false };
      },
    };
  }

  const google = {
    name: 'Google Forms',
    // answer pages only (viewform / formResponse), never the form editor
    matches: () => location.hostname === 'docs.google.com' && /^\/forms\/.*\/(viewform|formResponse)/.test(location.pathname),
    title: () => clean(document.title.replace(/\s*-\s*Google Forms\s*$/i, '')),
    description() {
      const heading = all(document, '[role="heading"]').find((h) => !h.closest('[role="listitem"]'));
      return heading ? textAfter(heading) : '';
    },
    items: () =>
      all(document, '[role="listitem"]').filter((el) => !el.parentElement.closest('[role="listitem"]') && isVisible(el)),
    parseItem(item) {
      const heading = item.querySelector('[role="heading"]');
      const base = { item, title: headingText(heading) || NO_TEXT, description: textAfter(heading) };

      const radios = all(item, '[role="radio"]');
      if (radios.length) return groupedChoices(base, item, radios, false, googleLabel) || { skip: 'needs-you' };
      const boxes = all(item, '[role="checkbox"]');
      if (boxes.length) return groupedChoices(base, item, boxes, true, googleLabel) || { skip: 'needs-you' };

      const inputs = all(item, 'input:not([type="hidden"])');
      const date = inputs.find((i) => i.type === 'date');
      if (date) return dateQuestion(base, date, 'yyyy-MM-dd');
      const time = inputs.find((i) => i.type === 'time');
      if (time) return timeQuestion(base, [time], null);
      // A time question: hour and minute boxes, and on a 12-hour clock an AM/PM menu (which is not a dropdown question).
      const ampmBox = all(item, '[role="listbox"]').find((l) => {
        const values = all(l, '[role="option"]').map((o) => (o.getAttribute('data-value') || clean(o.textContent)).toUpperCase());
        return values.length && values.every((v) => !v || v === 'AM' || v === 'PM');
      });
      const clock = inputs.filter((i) => /^(hours?|minutes?|seconds?)$/i.test(clean(i.getAttribute('aria-label') || '')));
      if (clock.length >= 2 || (ampmBox && inputs.filter((i) => TEXT_INPUT_TYPES.has(i.type)).length >= 2)) {
        const boxes = clock.length >= 2 ? clock : inputs.filter((i) => TEXT_INPUT_TYPES.has(i.type)).slice(0, 2);
        return timeQuestion(base, boxes, ampmBox ? googleDropdown(base, ampmBox, ['AM', 'PM']) : null);
      }

      const listbox = item.querySelector('[role="listbox"]');
      if (listbox) {
        const options = [
          ...new Set(
            all(listbox, '[role="option"]')
              .map((o) => o.getAttribute('data-value'))
              .filter((v) => v && v !== '__other_option__'),
          ),
        ];
        if (options.length) return googleDropdown(base, listbox, options);
      }

      const textarea = item.querySelector('textarea');
      if (textarea) return textQuestion(base, textarea, true);
      const email = inputs.find((i) => i.type === 'email');
      if (email) return email.value.trim() ? { skip: 'answered' } : { ...textQuestion(base, email, false), personal: 'email' };
      const input = inputs.find((i) => TEXT_INPUT_TYPES.has(i.type));
      if (input) return textQuestion(base, input, false);
      if (inputs.length) return { skip: 'needs-you' }; // date, time, file upload…
      return { skip: 'not-a-question' };
    },
    nextButton() {
      const byName = document.querySelector('[role="button"][jsname="OCpkoe"]');
      if (isVisible(byName)) return byName;
      return findButtonByText('[role="button"],button', NEXT_WORDS) || null;
    },
    backButton() {
      return findButtonByText('[role="button"],button', BACK_WORDS) || null;
    },
  };

  /* ================= Microsoft Forms ================= */

  function msTitle(item) {
    const t = item.querySelector('[data-automation-id="questionTitle"]') || item.querySelector('[role="heading"]');
    if (!t) return '';
    const text = richText(t, (copy) => {
      all(copy, '[data-automation-id="questionOrdinal"],.ordinal-number,button,[role="button"],svg,img').forEach((e) => e.remove());
      all(copy, '*').forEach((e) => {
        if (e.textContent.trim() === '*') e.remove();
      });
    });
    return text
      .replace(/^\d+\s*[.)]\s*/, '')
      .replace(/\(\s*\d+(\.\d+)?\s*points?\s*\)\s*$/i, '')
      .replace(/\s*\*$/, '')
      .trim();
  }

  // Text in a question outside its title and answers: the subtitle, a formula, a short passage.
  const MS_ANSWER_PARTS =
    '[data-automation-id="choiceItem"],[role="radiogroup"],[role="radio"],[role="checkbox"],[role="listbox"],' +
    '[role="combobox"],[role="option"],[data-automation-id="dropdown"],label,input,textarea,select,button,' +
    '[role="button"],[role="alert"],[aria-live],.sp-answer-note,[aria-roledescription*="drag" i],' +
    '[aria-roledescription*="sort" i],[draggable="true"]';
  function msDescription(item, title) {
    let text = richText(item, (copy) => {
      (copy.querySelector('[data-automation-id="questionTitle"]') || copy.querySelector('[role="heading"]'))?.remove();
      all(copy, MS_ANSWER_PARTS).forEach((e) => e.remove());
    });
    if (title && title !== NO_TEXT) text = text.replace(title, ' ');
    return text
      .replace(/\(\s*\d+(\.\d+)?\s*points?\s*\)/gi, ' ')
      .replace(/\brequired\b|^\s*\*|\*\s*$/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 800);
  }

  function msLabel(choice) {
    const one = (box) =>
      box && box.querySelectorAll('input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]').length === 1;
    const box = choice.closest('[data-automation-id="choiceItem"]') || choice.closest('label');
    let text = one(box) ? richText(box) : '';
    if (!text && choice.id) text = richText(document.querySelector(`label[for="${CSS.escape(choice.id)}"]`));
    if (!text) text = clean(choice.getAttribute('aria-label')) || textOfIds(choice.getAttribute('aria-labelledby'));
    if (!text && isNative(choice) && choice.value && choice.value !== 'on') text = choice.value;
    return text || clean(choice.textContent);
  }

  // The options of this dropdown's open menu. Ranking questions also use role="option" and
  // are always on screen, so options inside any other question are ignored.
  const visibleOptions = (trigger) => {
    const own = trigger.closest('[data-automation-id="questionItem"]');
    return all(document, '[role="option"]').filter((o) => {
      if (!isVisible(o)) return false;
      const item = o.closest('[data-automation-id="questionItem"]');
      if (item && item !== own) return false;
      return !o.closest('[data-sp-rank]'); // a ranking list in the same container
    });
  };

  async function openMenu(trigger) {
    // Mark lists already on screen before opening (ranking lists) so they never count as this menu.
    all(document, '[data-sp-rank]').forEach((list) => list.removeAttribute('data-sp-rank'));
    if (trigger.getAttribute('aria-expanded') !== 'true') {
      all(document, '[role="listbox"]').forEach((list) => {
        if (isVisible(list) && list.querySelector('[role="option"]') && !list.contains(trigger)) {
          list.setAttribute('data-sp-rank', '');
        }
      });
    }
    trigger.click();
    if (await waitFor(() => visibleOptions(trigger).length > 0, 800, 100)) return true;
    pointerClick(trigger);
    return waitFor(() => visibleOptions(trigger).length > 0, 800, 100);
  }

  async function closeMenu(trigger) {
    if (!visibleOptions(trigger).length) return;
    pressEscape(document.activeElement || trigger);
    if (await waitFor(() => !visibleOptions(trigger).length, 400, 100)) return;
    trigger.click();
    await sleep(200);
  }

  // A dropdown shows a placeholder like "Select your answer" until something is picked.
  function msDropdownAnswered(trigger) {
    const text = clean(trigger.textContent || trigger.value || '');
    if (!text || trigger.querySelector('[class*="placeholder" i]')) return false;
    if (trigger.getAttribute('aria-placeholder') && text === clean(trigger.getAttribute('aria-placeholder'))) return false;
    return !/^(select|choose|pick|seleccion|sélection|choisi|auswählen|wählen|selezion|selecione|escolha|kies|välj|wybierz|vyberte|seç|chọn|pilih|選択|선택|选择|請選擇|请选择|выбер|اختر|בחר|चुन)/i.test(text);
  }

  function msDropdown(base, trigger) {
    const rec = {
      ...base,
      type: 'dropdown',
      options: [],
      answered: msDropdownAnswered(trigger),
      async prepare() {
        if (rec.options.length) return;
        if (await openMenu(trigger)) {
          rec.options = [...new Set(visibleOptions(trigger).map((o) => clean(o.textContent)).filter(Boolean))];
        }
        await closeMenu(trigger);
      },
      async fill(answer) {
        const i = matchOption(answer, rec.options);
        if (i < 0) return { ok: false };
        const want = rec.options[i];
        if (!(await openMenu(trigger))) return { ok: false };
        const option = visibleOptions(trigger).find((o) => clean(o.textContent) === want);
        if (!option) {
          await closeMenu(trigger);
          return { ok: false };
        }
        option.click();
        await sleep(250);
        if (isVisible(option)) {
          pointerClick(option);
          await sleep(250);
        }
        await closeMenu(trigger);
        return { ok: true, note: want };
      },
    };
    return rec;
  }

  /* ================= ranking questions (drag to reorder) ================= */

  // Visible text of a ranking row, without its move buttons.
  function rankLabel(el) {
    const copy = el.cloneNode(true);
    all(copy, 'button,[role="button"],svg,[aria-hidden="true"]').forEach((e) => e.remove());
    return clean(copy.textContent) || clean(el.getAttribute('aria-label'));
  }

  // The reorderable rows of a ranking question, in their current order (re-read after every move).
  function rankRows(item) {
    const listbox = item.querySelector('[role="listbox"]');
    let rows = listbox ? all(listbox, '[role="option"]') : [];
    if (rows.length < 2) rows = all(item, '[draggable="true"]');
    if (rows.length < 2) rows = all(item, '[aria-roledescription*="drag" i],[aria-roledescription*="sort" i]');
    rows = rows.filter((r) => rankLabel(r) && !rows.some((o) => o !== r && o.contains(r)));
    return rows.length >= 2 ? rows : [];
  }

  // Turns the model's answer into the list of labels in the wanted order (or null).
  function rankOrder(answer, labels) {
    let list = answer;
    if (list && typeof list === 'object' && !Array.isArray(list)) {
      const entries = Object.entries(list);
      list = entries.every(([k]) => /^\d+$/.test(k))
        ? entries.sort((a, b) => a[0] - b[0]).map(([, v]) => v) // {"1": "text", "2": "text"}
        : entries.sort((a, b) => Number(a[1]) - Number(b[1])).map(([k]) => k); // {"text": 1}
    }
    if (typeof list === 'string') list = list.split(/\n+|\s*;\s*|\s*(?:->|→|>)\s*/);
    if (!Array.isArray(list)) return null;
    const numeric = list.every((v) => /^\d+$/.test(String(v).trim()) && v >= 1 && v <= labels.length);
    const picked = [];
    for (const v of list) {
      const i = numeric && !labels.every((l) => /^\d+$/.test(l))
        ? Number(v) - 1
        : matchOption(String(v).replace(/^\s*(step\s*)?\d+\s*[.):-]\s*/i, ''), labels);
      if (i >= 0 && !picked.includes(i)) picked.push(i);
    }
    if (picked.length < Math.ceil(labels.length / 2)) return null;
    labels.forEach((_, i) => !picked.includes(i) && picked.push(i));
    return picked.map((i) => labels[i]);
  }

  function hover(el) {
    const r = el.getBoundingClientRect();
    const at = { bubbles: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, { ...at, pointerType: 'mouse' }) : new MouseEvent(type, at));
    }
    el.focus({ preventScroll: true });
  }

  function moveButton(row, dir) {
    const scope = [row, row.parentElement].filter(Boolean);
    const want = dir === 'up' ? /\b(up|higher|raise)\b|上/i : /\b(down|lower)\b|下/i;
    const avoid = dir === 'up' ? /\bdown\b|下/i : /\bup\b|上/i;
    for (const root of scope) {
      const found = all(root, 'button,[role="button"]').find((b) => {
        const label = `${b.getAttribute('aria-label') || ''} ${b.title || ''} ${b.textContent || ''} ${b.innerHTML.match(/(chevron|arrow)[-_ ]?(up|down)/i)?.[0] || ''}`;
        return want.test(label) && !avoid.test(label);
      });
      if (found) return found;
    }
    return null;
  }

  async function sendKeys(el, keys) {
    el.focus({ preventScroll: true });
    // Like real typing, each key goes to whatever has focus now (the list may re-render between keys).
    const target = () => {
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return active;
      return el.isConnected ? el : document.body;
    };
    for (const k of keys) {
      const code = k.key === ' ' ? 'Space' : k.key;
      const keyCode = { ' ': 32, Enter: 13, ArrowUp: 38, ArrowDown: 40, Escape: 27 }[k.key];
      const init = { key: k.key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, ...k };
      const to = target();
      to.dispatchEvent(new KeyboardEvent('keydown', init));
      to.dispatchEvent(new KeyboardEvent('keyup', init));
      await sleep(140);
    }
    return true;
  }

  async function pointerDrag(row, target) {
    const a = row.getBoundingClientRect();
    const b = target.getBoundingClientRect();
    const start = { x: a.left + a.width / 2, y: a.top + a.height / 2 };
    const end = { x: b.left + b.width / 2, y: b.top + Math.min(6, b.height / 4) };
    const fire = (el, type, p, buttons) => {
      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y, button: 0, buttons };
      el.dispatchEvent(type.startsWith('pointer') ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }) : new MouseEvent(type, init));
    };
    fire(row, 'pointerdown', start, 1);
    fire(row, 'mousedown', start, 1);
    await sleep(60);
    const steps = 12;
    for (let s = 1; s <= steps; s++) {
      const p = { x: start.x + ((end.x - start.x) * s) / steps, y: start.y + ((end.y - start.y) * s) / steps };
      const over = document.elementFromPoint(p.x, p.y) || document.body;
      fire(over, 'pointermove', p, 1);
      fire(over, 'mousemove', p, 1);
      await sleep(25);
    }
    const over = document.elementFromPoint(end.x, end.y) || document.body;
    fire(over, 'pointerup', end, 0);
    fire(over, 'mouseup', end, 0);
    return true;
  }

  async function html5Drag(row, target) {
    const b = target.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, composed: true, clientX: b.left + b.width / 2, clientY: b.top + Math.min(6, b.height / 4) };
    const dataTransfer = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { ...at, dataTransfer }));
    await sleep(40);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { ...at, dataTransfer }));
      await sleep(40);
    }
    row.dispatchEvent(new DragEvent('dragend', { ...at, dataTransfer }));
    return true;
  }

  // Different builds of Microsoft Forms reorder in different ways, so try each and keep the one that works.
  const MOVE_UP_METHODS = [
    { name: 'buttons', run: async (row) => { hover(row); await sleep(150); const b = moveButton(row, 'up'); if (!b) return false; b.click(); return true; } },
    { name: 'alt+up', run: (row) => sendKeys(row, [{ key: 'ArrowUp', altKey: true }]) },
    { name: 'ctrl+up', run: (row) => sendKeys(row, [{ key: 'ArrowUp', ctrlKey: true }]) },
    { name: 'space-lift', run: (row) => sendKeys(row, [{ key: ' ' }, { key: 'ArrowUp' }, { key: ' ' }]) },
    { name: 'enter-lift', run: (row) => sendKeys(row, [{ key: 'Enter' }, { key: 'ArrowUp' }, { key: 'Enter' }]) },
    { name: 'pointer-drag', run: (row, prev) => pointerDrag(row, prev) },
    { name: 'html5-drag', run: (row, prev) => html5Drag(row, prev) },
  ];
  let workingMoveMethod = null;

  async function moveUpOne(item, label) {
    const order = () => rankRows(item).map(rankLabel);
    const start = order().indexOf(label);
    if (start <= 0) return false;
    const methods = workingMoveMethod
      ? [workingMoveMethod, ...MOVE_UP_METHODS.filter((m) => m !== workingMoveMethod)]
      : MOVE_UP_METHODS;
    for (const method of methods) {
      const at = order().indexOf(label); // re-read: a failed attempt may have shuffled things
      if (at < 0) return false;
      if (at < start) return true;
      const rows = rankRows(item);
      try {
        await method.run(rows[at], rows[at - 1]);
      } catch (err) {
        console.warn('[solverplug] ranking move failed', method.name, err);
      }
      const moved = await waitFor(() => {
        const now = order().indexOf(label);
        return now >= 0 && now < at;
      }, 700, 100);
      if (moved) {
        workingMoveMethod = method;
        return true;
      }
      const row = rankRows(item)[order().indexOf(label)];
      await sendKeys(row || document.body, [{ key: 'Escape' }]); // cancel a half-started drag
    }
    return false;
  }

  const rankKey = (base, labels) => `${base.title}|${[...labels].sort().join('|')}`.slice(0, 400);
  const rankedDone = () => {
    try {
      return new Set(JSON.parse(sessionStorage.getItem(RANKED_KEY) || '[]'));
    } catch {
      return new Set();
    }
  };

  function rankingQuestion(base, item) {
    const labels = rankRows(item).map(rankLabel);
    const key = rankKey(base, labels);
    return {
      ...base,
      type: 'ranking',
      options: labels,
      answered: rankedDone().has(key), // done earlier in this tab (the page can't show it)
      async fill(answer) {
        const target = rankOrder(answer, labels);
        if (!target) return { ok: false };
        const summary = target.map((l, i) => `${i + 1}. ${l}`).join('\n');
        const order = () => rankRows(item).map(rankLabel);
        let moves = 0;
        for (let i = 0; i < target.length; i++) {
          let guard = 0;
          while (order().indexOf(target[i]) > i && guard++ <= target.length) {
            if (!(await moveUpOne(item, target[i]))) return { ok: false, hint: `drag into this order:\n${summary}` };
            moves++;
          }
        }
        // Forms may not save a ranking nobody touched, so nudge it once if it was already right.
        if (!moves && target.length > 1 && (await moveUpOne(item, target[1]))) await moveUpOne(item, target[0]);
        const done = order().every((l, i) => l === target[i]);
        if (done) sessionStorage.setItem(RANKED_KEY, JSON.stringify([...rankedDone(), key].slice(-200)));
        return done ? { ok: true, note: `ranked:\n${summary}` } : { ok: false, hint: `drag into this order:\n${summary}` };
      },
    };
  }

  function msContainerFor(title) {
    let el = title;
    for (let i = 0; i < 7 && el.parentElement; i++) {
      el = el.parentElement;
      if (el.querySelector(CONTROL_SELECTOR)) return el;
    }
    return null;
  }

  const microsoft = {
    name: 'Microsoft Forms',
    matches: () =>
      /(^|\.)forms\.(office|microsoft)\.com$|(^|\.)forms\.cloud\.microsoft$/.test(location.hostname) &&
      !/design|analysis|admin/i.test(location.pathname), // not the form editor / results pages
    title() {
      const el = document.querySelector('[data-automation-id="formTitle"]');
      return clean(el ? el.textContent : document.title.replace(/\s*-\s*Microsoft Forms\s*$/i, '')).slice(0, 200);
    },
    description: () => clean(document.querySelector('[data-automation-id="formDescription"]')?.textContent).slice(0, 600),
    items() {
      let items = all(document, '[data-automation-id="questionItem"]');
      if (!items.length) items = all(document, '[data-automation-id="questionTitle"]').map(msContainerFor).filter(Boolean);
      items = [...new Set(items)].filter(isVisible); // only the page on screen (hidden pages may stay in the DOM)
      return items.filter((el) => !items.some((o) => o !== el && o.contains(el)));
    },
    parseItem(item) {
      const title = msTitle(item) || NO_TEXT;
      const base = { item, title, description: msDescription(item, title) };

      let radios = all(item, 'input[type="radio"]');
      if (!radios.length) radios = all(item, '[role="radio"]');
      if (radios.length) return groupedChoices(base, item, radios, false, msLabel) || { skip: 'needs-you' };
      let boxes = all(item, 'input[type="checkbox"]');
      if (!boxes.length) boxes = all(item, '[role="checkbox"]');
      if (boxes.length) return groupedChoices(base, item, boxes, true, msLabel) || { skip: 'needs-you' };

      const trigger = item.querySelector('[role="combobox"],[aria-haspopup="listbox"],[data-automation-id="dropdown"]');
      if (trigger) return msDropdown(base, trigger);
      if (!item.querySelector('textarea,input:not([type="hidden"])') && rankRows(item).length) return rankingQuestion(base, item);

      const textarea = item.querySelector('textarea');
      if (textarea) return textQuestion(base, textarea, true);
      const inputs = all(item, 'input:not([type="hidden"])');
      const input =
        item.querySelector('input[data-automation-id="textInput"]') || inputs.find((i) => TEXT_INPUT_TYPES.has(i.type));
      if (input) {
        const hint = `${input.placeholder || ''} ${input.getAttribute('aria-label') || ''}`;
        if (/yyyy|date/i.test(hint)) {
          const pattern = hint.match(/[dMy]{1,4}([/.-])[dMy]{1,4}\1[dMy]{1,4}/)?.[0] || 'M/d/yyyy';
          return dateQuestion(base, input, pattern);
        }
        return textQuestion(base, input, false);
      }
      if (rankRows(item).length) return rankingQuestion(base, item);
      if (inputs.length || item.querySelector('[role="slider"],[draggable="true"]')) return { skip: 'needs-you' };
      return { skip: 'not-a-question' };
    },
    nextButton() {
      const btn = document.querySelector('[data-automation-id="nextButton"]');
      if (isVisible(btn) && !btn.disabled) return btn;
      return findButtonByText('button,[role="button"]', NEXT_WORDS) || null;
    },
    backButton() {
      const btn = document.querySelector('[data-automation-id="backButton"],[data-automation-id="previousButton"]');
      if (isVisible(btn) && !btn.disabled) return btn;
      return findButtonByText('button,[role="button"]', BACK_WORDS) || null;
    },
  };

  const platform = [google, microsoft].find((p) => p.matches());
  if (!platform) return;

  /* ================= pictures (graphs, diagrams, image questions) ================= */

  // Pictures are sent to DeepSeek, which can see them. If the model won't take images, the background
  // worker reads their text with OCR instead.
  const MAX_PAGE_IMAGES = 60;
  const imageCache = new Map(); // src -> prepared data URL ('' when it couldn't be loaded)
  const formulaShots = new WeakMap();
  let pictureLog = []; // how each picture on the last filled page was loaded, for diagnostics
  let carriedPictures = null; // { section, dataUrls } a diagram that "the following questions" are about
  // The last question filled (on this or an earlier page) and the last pictures seen, for questions that say
  // "from the table in the previous question". Kept in sessionStorage so it survives Google Forms page loads.
  let lastQuestion = null; // { form, text }
  let lastPictures = null; // [dataUrl]
  try {
    const saved = JSON.parse(sessionStorage.getItem(LAST_KEY) || 'null');
    if (saved?.question?.form === platform.title() && saved.question.key === formKey()) {
      lastQuestion = saved.question || null;
      lastPictures = Array.isArray(saved.pictures) && saved.pictures.length ? saved.pictures : null;
    }
  } catch {
    /* nothing saved */
  }

  function formKey() {
    const url = new URL(location.href);
    return url.origin + url.pathname.replace(/\/(viewform|formResponse)$/, '') + '|' + (url.searchParams.get('id') || '');
  }

  function tableIn(item) {
    const tables = all(item, 'table').filter(t => !t.querySelector(CONTROL_SELECTOR) && !t.querySelector('table'));
    if (tables.length !== 1) return null;
    const rows = Array.from(tables[0].rows, row => Array.from(row.cells, cell => clean(cell.textContent)));
    if (rows.length < 3 || rows.length > 200 || rows[0].length > 20) return null;
    return { columns: rows[0], rows: rows.slice(1) };
  }

  function usableImages(root) {
    return all(root, 'img').filter((img) => {
      if (img.closest('#solverplug-host')) return false;
      if (!(img.currentSrc || img.src)) return false;
      const r = img.getBoundingClientRect();
      const w = Math.max(img.naturalWidth || 0, r.width);
      const h = Math.max(img.naturalHeight || 0, r.height);
      return r.width >= 16 && w >= 40 && h >= 20; // skip icons and hidden images
    });
  }

  // The answer option an element belongs to (smallest ancestor holding exactly one option), or null.
  function ownerChoice(el, choices, item) {
    for (let node = el.parentElement; node && node !== item; node = node.parentElement) {
      const inside = choices.filter((c) => node.contains(c));
      if (inside.length === 1) return inside[0];
      if (inside.length > 1) return null;
    }
    return null;
  }

  async function toDataUrl(src) {
    if (src.startsWith('data:')) return src;
    const res = await fetch(src, { credentials: 'include' });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) throw new Error('not an image');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // Background worker -> offscreen page: returns the picture as a data URL sized for DeepSeek.
  async function preparePicture(req) {
    const res = await chrome.runtime.sendMessage({ type: 'image', ...req });
    if (!res || res.error || !res.dataUrl) throw new Error(res?.error || 'no picture');
    return res.dataUrl;
  }

  // Screenshot of part of the tab: for images that can't be downloaded and formulas drawn without text.
  // Works after the extension icon or shortcut was used on this tab (Chrome only allows screenshots then).
  async function captureElement(el) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      await sleep(350);
      const r = el.getBoundingClientRect();
      const pad = 6;
      const left = Math.max(0, r.left - pad);
      const top = Math.max(0, r.top - pad);
      const right = Math.min(window.innerWidth, r.right + pad);
      const bottom = Math.min(window.innerHeight, r.bottom + pad);
      if (right - left < 10 || bottom - top < 10) return '';
      const dpr = window.devicePixelRatio || 1;
      ui.setHidden(true);
      await sleep(80);
      const capture = { x: left * dpr, y: top * dpr, w: (right - left) * dpr, h: (bottom - top) * dpr };
      try {
        return await preparePicture({ capture });
      } catch (err) {
        if (!/quota|per_second/i.test(err.message)) throw err;
        await sleep(1100); // Chrome allows only 2 screenshots a second
        return await preparePicture({ capture });
      }
    } catch (err) {
      pictureLog.push({ screenshot: 'failed', error: String(err.message || err).slice(0, 160) });
      return '';
    } finally {
      ui.setHidden(false);
    }
  }

  // Draws an already loaded <img> onto a canvas: no download needed, but only works for same-site images.
  function imageFromElement(img) {
    if (!img.complete || !img.naturalWidth) throw new Error('not loaded');
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL('image/png'); // throws for cross-site images
  }

  // An image as a data URL. Tries, in order: download it in the page, copy the loaded image, let the
  // extension download it, then screenshot it.
  async function loadImage(img) {
    const src = img.currentSrc || img.src;
    if (imageCache.has(src)) return imageCache.get(src);
    const log = { host: /^https?:/.test(src) ? new URL(src).host : src.slice(0, 10), size: `${img.naturalWidth}x${img.naturalHeight}`, errors: [] };
    pictureLog.push(log);
    const attempts = [
      ['page download', async () => preparePicture({ dataUrl: await toDataUrl(src) })],
      ['copy from page', async () => preparePicture({ dataUrl: imageFromElement(img) })],
      ['extension download', async () => (/^https?:/.test(src) ? preparePicture({ src }) : '')],
      ['screenshot', async () => captureElement(img)],
    ];
    let url = '';
    for (const [how, attempt] of attempts) {
      try {
        url = await attempt();
      } catch (err) {
        log.errors.push(`${how}: ${String(err.message || err).slice(0, 120)}`);
        url = '';
      }
      if (url) {
        log.loadedBy = how;
        break;
      }
    }
    if (!url) log.loadedBy = 'nothing worked';
    if (url) imageCache.set(src, url);
    return url;
  }

  async function loadFormula(el) {
    if (!formulaShots.has(el)) formulaShots.set(el, await captureElement(el));
    return formulaShots.get(el);
  }

  const pictureCount = (page) =>
    page.sourceRecords.reduce((sum, r) => sum + usableImages(r.item).length + unreadFormulas(r.item).length, 0) +
    page.contextItems.reduce((sum, item) => sum + Math.min(3, usableImages(item).length), 0) +
    carriedCount(page);

  // Pictures from an earlier page that questions here are about ("the following questions…", "the table in
  // the previous question"), so they still get loaded on a page with no pictures of its own.
  function carriedCount(page) {
    const texts = page.sourceRecords.map((r) => `${r.title} ${r.description || ''}`);
    let n = 0;
    if (carriedPictures && (carriedPictures.announced || texts.some((t) => REFERS_TO_PICTURE.test(t)))) n += carriedPictures.dataUrls.length;
    if (lastPictures && texts.some((t) => PREVIOUS_REF.test(t))) n += lastPictures.length;
    return n;
  }

  // "The following questions in this section are about this diagram" and similar.
  const ANNOUNCES_PICTURE =
    /\b(following|next|remaining|these|below|rest of the|all) (\w+ ){0,3}questions?\b[^.?!]{0,80}\b(diagram|graph|figure|chart|picture|image|table|data|map)|\b(diagram|graph|figure|chart|picture|image|table)\b[^.?!]{0,60}\b(following|next|remaining) (\w+ ){0,2}questions?/i;
  const REFERS_TO_PICTURE =
    /\b(diagram|graph|figure|chart|picture|image|table|curve|curves|shaded|axis|plotted|shown above|above)\b/i;
  // "following from the previous question", "the table above", "same data as before"…
  const PREVIOUS_REF =
    /\b(previous|preceding|last|earlier|prior|above) (\w+ ){0,2}(question|table|diagram|graph|figure|chart|data|picture|case|part)s?\b|\bsame (\w+ )?(table|diagram|graph|figure|chart|data|picture)\b|\b(from|in|using) (the )?(question|part) (above|before)\b|\b(table|diagram|graph|figure|chart|data|picture) (shown )?above\b/i;

  // Loads the page's pictures (question images, picture options, formulas drawn without text, images
  // between questions), numbers them "image 1", "image 2"..., and tags each question with its own.
  // A diagram that later questions are about is attached to those questions too.
  async function collectPictures(page) {
    pictureLog = [];
    const images = [];
    const idOf = new Map();
    const add = (dataUrl) => {
      if (!dataUrl) return null;
      if (idOf.has(dataUrl)) return idOf.get(dataUrl);
      if (images.length >= MAX_PAGE_IMAGES) return null;
      const id = `image ${images.length + 1}`;
      images.push({ id, dataUrl });
      idOf.set(dataUrl, id);
      return id;
    };
    for (const rec of page.sourceRecords) {
      if (carriedPictures && rec.section && carriedPictures.section && rec.section !== carriedPictures.section) carriedPictures = null;
      const choices = rec.choices || [];
      const own = [];
      const attach = (id, el, formula) => {
        const owner = choices.length ? ownerChoice(el, choices, rec.item) : null;
        const tag = formula ? `[formula, see ${id}]` : `[${id}]`;
        if (owner) {
          const i = choices.indexOf(owner);
          rec.labels[i] = formula && rec.labels[i].includes('[formula]') ? rec.labels[i].replace('[formula]', tag) : `${rec.labels[i]} ${tag}`;
          return;
        }
        own.push(id);
        if (!formula) return;
        if (rec.title.includes('[formula]')) rec.title = rec.title.replace('[formula]', tag);
        else if (rec.description && rec.description.includes('[formula]')) rec.description = rec.description.replace('[formula]', tag);
      };
      for (const img of usableImages(rec.item)) {
        const id = add(await loadImage(img));
        if (id) attach(id, img, false);
        else if (!(choices.length && ownerChoice(img, choices, rec.item))) rec.pictureMissing = true;
      }
      for (const el of unreadFormulas(rec.item)) {
        const id = add(await loadFormula(el));
        if (id) attach(id, el, true);
        else rec.formulaMissing = true;
      }
      const text = `${rec.title} ${rec.description || ''}`;
      if (own.length) {
        rec.images = [...new Set(own)];
        if (ANNOUNCES_PICTURE.test(text) || REFERS_TO_PICTURE.test(text)) {
          // later questions may be about this diagram without showing it again
          carriedPictures = {
            section: rec.section || '',
            announced: ANNOUNCES_PICTURE.test(text),
            dataUrls: rec.images.map((id) => images.find((i) => i.id === id).dataUrl),
          };
        }
      } else if (carriedPictures && (carriedPictures.section === (rec.section || '') || !rec.section)) {
        if (!rec.pictureMissing && !PREVIOUS_REF.test(text) && (carriedPictures.announced || REFERS_TO_PICTURE.test(text))) {
          const ids = carriedPictures.dataUrls.map(add).filter(Boolean);
          if (ids.length) {
            rec.images = ids;
            rec.sharedPicture = true;
          }
        }
      }
      if (!rec.pictureMissing && !rec.images && lastPictures && PREVIOUS_REF.test(text)) {
        // "following from the table in the previous question": show it the last question's pictures again
        const ids = lastPictures.map(add).filter(Boolean);
        if (ids.length) {
          rec.images = ids;
          rec.sharedPicture = true;
        }
      }
      // what "the previous question" means for the next one
      lastPictures = rec.images ? rec.images.map((id) => images.find((i) => i.id === id).dataUrl) : null;
    }
    const pageImages = [];
    for (const item of page.contextItems) {
      for (const img of usableImages(item).slice(0, 3)) {
        const id = add(await loadImage(img));
        if (id) pageImages.push(id);
      }
    }
    return { images, pageImages: [...new Set(pageImages)] };
  }

  /* ================= section context ================= */

  // Strips anything personal that can sit in form headers (signed-in email, "Hi, Name.").
  const scrubContext = (text) =>
    clean(text)
      .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '')
      .replace(/\bhi,?\s+[^.!?]{1,60}[.!?]/gi, '')
      .replace(/switch accounts?|not shared|\*\s*indicates required question|required/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

  function fragmentText(range) {
    const frag = range.cloneContents();
    all(frag, 'script,style,noscript,button,[role="button"],#solverplug-host,.sp-answer-note').forEach((e) => e.remove());
    // join text pieces with spaces so "Case 2" and the next block don't run together
    const parts = [];
    const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) parts.push(walker.currentNode.nodeValue);
    return parts.join(' ');
  }

  // Section title/description above the first question on the page (headings only, to skip header clutter).
  function sectionBeforeFirst(first, questionItems) {
    const formTitle = clean(platform.title()).toLowerCase();
    const headings = all(document, '[role="heading"],h1,h2,h3,h4').filter((h) => {
      const t = clean(h.textContent).toLowerCase();
      return (
        t &&
        t !== formTitle &&
        !/^(microsoft forms|google forms|forms)$/.test(t) &&
        !questionItems.some((q) => q.contains(h)) &&
        !h.closest('#solverplug-host') &&
        h.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING
      );
    });
    const h = headings.pop();
    return h ? `${clean(h.textContent)} ${textAfter(h)}` : '';
  }

  // For each question: the most recent section text before it (a section applies until the next one).
  function sectionTexts(questionItems) {
    let current = '';
    return questionItems.map((item, i) => {
      let text = '';
      try {
        if (i === 0) {
          text = sectionBeforeFirst(item, questionItems);
        } else {
          const range = document.createRange();
          range.setStartAfter(questionItems[i - 1]);
          range.setEndBefore(item);
          text = fragmentText(range);
        }
      } catch {
        text = '';
      }
      text = scrubContext(text);
      if (text.length >= 3) current = text.slice(-800);
      return current;
    });
  }

  /* ================= scanning a page ================= */

  /* ================= your own details ================= */

  // Questions that ask for the respondent's own details. Matched on the whole (short) title, so a quiz
  // question like "Name three causes of the war" is never taken for one.
  const END = String.raw`\s*(?:\(.*\))?\s*[:?.*]*\s*$`;
  const PERSONAL = [
    ['firstName', new RegExp(String.raw`^(?:your\s+)?(?:first|given)\s+name` + END, 'i')],
    ['lastName', new RegExp(String.raw`^(?:your\s+)?(?:last\s+name|family\s+name|surname)` + END, 'i')],
    ['name', new RegExp(String.raw`^(?:please\s+)?(?:(?:enter|write|type|what\s+is|what's|state)\s+)?(?:your\s+)?(?:full\s+|complete\s+|student'?s?\s+)?name(?:\s+(?:and|&)\s+surname)?` + END, 'i')],
    ['email', new RegExp(String.raw`^(?:please\s+)?(?:(?:enter|what\s+is|what's)\s+)?(?:your\s+)?(?:school\s+|student\s+|work\s+|personal\s+)?e-?mail(?:\s+address)?` + END, 'i')],
    ['studentId', new RegExp(String.raw`^(?:(?:enter|what\s+is|what's)\s+)?(?:your\s+)?(?:(?:student|school|admission|roll|matric(?:ulation)?|candidate|employee|staff)\s*(?:id|no\.?|number|#)|id(?:\s+(?:number|no\.?))?)` + END, 'i')],
    ['group', new RegExp(String.raw`^(?:(?:what\s+is|which)\s+)?(?:your\s+)?(?:class|section|group|homeroom|tutor\s+group|form\s+class|period|year\s+group|grade|cohort)` + END, 'i')],
  ];

  function personalField(title) {
    const t = clean(title);
    if (!t || t.length > 60) return null;
    return PERSONAL.find(([, re]) => re.test(t))?.[0] || null;
  }

  function profileValue(settings, field) {
    const name = clean(settings?.myName || '');
    const parts = name.split(' ').filter(Boolean);
    const values = {
      name,
      firstName: parts[0] || '',
      lastName: parts.length > 1 ? parts.slice(1).join(' ') : '',
      email: settings?.myEmail,
      studentId: settings?.myId,
      group: settings?.myClass,
    };
    return clean(values[field] || '');
  }

  // Your details never leave this device: blank them out of anything sent to DeepSeek.
  function scrubProfile(settings, value) {
    const secrets = [settings.myName, settings.myEmail, settings.myId]
      .map((v) => clean(v || ''))
      .filter((v) => v.length >= 3 && !/["\\]/.test(v));
    if (!secrets.length) return value;
    let text = JSON.stringify(value);
    for (const v of secrets) text = text.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[me]');
    return JSON.parse(text);
  }

  function scan(settings) {
    const records = [];
    const sourceRecords = [];
    const needsYou = [];
    const contextItems = [];
    let detected = 0;
    let alreadyAnswered = 0;
    const parsed = platform.items().map((item) => {
      try {
        return { item, rec: platform.parseItem(item) };
      } catch (err) {
        console.warn('[solverplug] could not read a question', err);
        return { item, rec: { skip: 'needs-you' } };
      }
    });
    const questionItems = parsed.filter((p) => p.rec.skip !== 'not-a-question').map((p) => p.item);
    const sections = settings ? sectionTexts(questionItems) : [];
    for (const { item, rec } of parsed) {
      if (rec.skip === 'not-a-question') {
        if (usableImages(item).length) contextItems.push(item);
        continue;
      }
      rec.section = sections[questionItems.indexOf(item)] || '';
      rec.item = item;
      if (!rec.title) rec.title = itemTitle(item);
      if (!rec.skip) {
        rec.personal ||= personalField(rec.title);
        if (rec.personal) {
          // Filled from your details, or left for you; never sent to DeepSeek either way.
          const value = profileValue(settings, rec.personal);
          if (value) rec.localAnswer = value;
          else rec.skip = 'needs-you';
        }
      }
      if (settings) rec.table = tableIn(item);
      sourceRecords.push(rec);
      detected++;
      if (rec.skip === 'needs-you') needsYou.push(item);
      if (rec.skip === 'answered') alreadyAnswered++;
      if (rec.skip) continue;
      if (settings && settings.skipAnswered && rec.answered) {
        alreadyAnswered++;
        continue;
      }
      rec.id = records.length + 1;
      records.push(rec);
    }
    return { records, sourceRecords, needsYou, contextItems, detected, alreadyAnswered };
  }

  function pageKind() {
    return platform.nextButton() ? 'Multi-page' : 'Single / last page';
  }

  function pageSignature() {
    const items = platform.items();
    return `${location.href}|${items.length}|${items
      .slice(0, 3)
      .map((i) => clean(i.textContent).slice(0, 80))
      .join('|')}`;
  }

  function clearMarks() {
    all(document, '.sp-answer-note').forEach((el) => el.remove());
    all(document, '.sp-needs-you').forEach((el) => el.classList.remove('sp-needs-you'));
    all(document, '[data-sp-state]').forEach((el) => {
      delete el.dataset.spState;
      delete el.dataset.spAnswer;
      delete el.dataset.spWhy;
      delete el.dataset.spQ;
    });
  }

  // Remembers what happened to a question, for the popup's answer list.
  function markItem(item, state, answer, question, reason = '') {
    item.dataset.spWhy = reason.slice(0, 350);
    item.dataset.spState = state; // ok | guess | you
    item.dataset.spAnswer = String(answer || '').slice(0, 300);
    if (question) item.dataset.spQ = String(question).slice(0, 200);
  }

  function itemTitle(item) {
    try {
      return platform === google ? headingText(item.querySelector('[role="heading"]')) : msTitle(item);
    } catch {
      return '';
    }
  }

  function addNote(item, text, isHint = false, reason = '') {
    const note = document.createElement('div');
    note.className = isHint ? 'sp-answer-note sp-hint' : 'sp-answer-note';
    note.textContent = isHint ? `➜ ${text}` : `✓ ${text}`;
    if (reason) { note.dataset.why = reason; note.tabIndex = 0; note.setAttribute('aria-label', text + '. ' + reason); }
    item.appendChild(note);
  }

  /* ================= talking to the background worker ================= */

  function requestAnswers(payload) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = chrome.runtime.connect({ name: 'solve' });
      } catch {
        reject(new Error('the extension was reloaded, refresh this page and try again'));
        return;
      }
      let settled = false;
      // Pings keep the service worker awake while DeepSeek is working.
      const ping = setInterval(() => {
        try {
          port.postMessage({ type: 'ping' });
        } catch {
          /* port gone */
        }
      }, 10000);
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearInterval(ping);
        try {
          port.disconnect();
        } catch {
          /* already closed */
        }
        fn(value);
      };
      port.onMessage.addListener((msg) => {
        if (msg.type === 'progress') {
          const step = msg.step;
          if (step && step.total) report(msg.text, 'busy', { progress: 0.08 + (0.77 * step.done) / step.total, short: `${step.done}/${step.total}` });
          else report(msg.text, 'busy', { short: /think/i.test(msg.text) ? 'Thinking' : /double/i.test(msg.text) ? 'Checking' : 'Asking' });
        }
        else if (msg.type === 'result') finish(resolve, msg);
        else if (msg.type === 'error') finish(reject, new Error(msg.error));
      });
      port.onDisconnect.addListener(() => finish(reject, new Error('lost connection to the extension, try again')));
      port.postMessage({ type: 'solve', payload });
    });
  }

  const getSettings = () => chrome.storage.local.get(SP_DEFAULTS);

  /* ================= main flow ================= */

  let busy = false;
  let lastStatus = null;
  let unloading = false;
  window.addEventListener('pagehide', () => (unloading = true));

  // Fills the questions on the current page. Returns { hasNext } or null when it couldn't run.
  // Saves the page's last question (and the last pictures) for a "previous question" on the next page.
  function rememberLast(rec, answers) {
    if (!rec) return;
    let text = rec.title === NO_TEXT ? '(a question shown as a picture)' : rec.title;
    if (rec.description) text += ` | ${rec.description}`;
    if (rec.options) text += ` | options: ${rec.options.join(' / ')}`;
    const answer = answers[String(rec.id)];
    if (answer !== null && answer !== undefined) text += ` | answered: ${typeof answer === 'string' ? answer : JSON.stringify(answer)}`;
    lastQuestion = { form: platform.title(), key: formKey(), text: text.slice(0, 1500), table: rec.table || null };
    let pictures = lastPictures || [];
    if (pictures.join('').length > 2500000) pictures = []; // keep sessionStorage well under its limit
    try {
      sessionStorage.setItem(LAST_KEY, JSON.stringify({ question: lastQuestion, pictures: pictures.slice(0, 3) }));
    } catch {
      sessionStorage.setItem(LAST_KEY, JSON.stringify({ question: lastQuestion, pictures: [] }));
    }
  }

  // Answers given on earlier pages of this form (this tab only), so later answers stay consistent with them.
  function readHistory() {
    try {
      const h = JSON.parse(sessionStorage.getItem(HISTORY_KEY) || 'null');
      return h && h.key === formKey() && Array.isArray(h.items) ? h.items : [];
    } catch {
      return [];
    }
  }

  function saveHistory(records, answers) {
    const items = readHistory();
    for (const r of records) {
      const a = answers[String(r.id)];
      if (a == null || r.localAnswer != null || r.title === NO_TEXT) continue;
      const q = r.title.slice(0, 120);
      const value = (typeof a === 'string' ? a : JSON.stringify(a)).slice(0, 120);
      const at = items.findIndex((it) => it[0] === q);
      if (at >= 0) items.splice(at, 1);
      items.push([q, value]);
    }
    try {
      sessionStorage.setItem(HISTORY_KEY, JSON.stringify({ key: formKey(), items: items.slice(-40) }));
    } catch {
      /* storage full: consistency hints are optional */
    }
  }

  // Earlier answers to send with this page: not this page's own questions, newest last, kept short.
  function earlierAnswers(records) {
    const here = new Set(records.map((r) => r.title.slice(0, 120)));
    const out = [];
    let size = 0;
    for (const [q, a] of readHistory().filter(([q]) => !here.has(q)).reverse()) {
      size += q.length + a.length + 8;
      if (size > 2200) break;
      out.unshift(`${q} => ${a}`);
    }
    return out;
  }

  // The message a form shows under a question it won't accept ("Must be at least 20 characters").
  function validationError(item) {
    const text = clean(
      all(item, '[role="alert"],[aria-live="assertive"],[data-automation-id*="error" i],[class*="error" i]')
        .filter((e) => !e.closest('.sp-answer-note,#solverplug-host') && isVisible(e) && !e.querySelector(CONTROL_SELECTOR))
        .map((e) => e.textContent)
        .join(' '),
    );
    if (!text || (/required/i.test(text) && text.length < 60)) return ''; // "This is a required question"
    return [...new Set(text.split(/(?<=[.!])\s+/))].join(' ').slice(0, 240);
  }

  // Fills the current page. onlyEmpty: leave answered questions alone (used by the backsweep).
  async function fillPage({ onlyEmpty = false } = {}) {
    const settings = await getSettings();
    if (onlyEmpty) settings.skipAnswered = true;
    clearMarks();
    const page = scan(settings);
    for (const [index, rec] of page.sourceRecords.entries()) {
      if (!PREVIOUS_REF.test(rec.title + ' ' + (rec.description || ''))) continue;
      const prev = page.sourceRecords[index - 1];
      if (prev) {
        rec.previousText = [prev.title, prev.description].filter(Boolean).join(' ').slice(0, 1200);
        rec.table ||= prev.table;
      } else if (lastQuestion?.key === formKey()) {
        rec.previousText = lastQuestion.text;
        rec.table ||= lastQuestion.table;
      }
    }
    ui.setCount(page.detected);
    page.needsYou.forEach((el) => {
      el.classList.add('sp-needs-you');
      markItem(el, 'you', '', itemTitle(el));
    });

    if (!page.records.length) {
      // The next page may depend on the last question even if this one was already filled.
      if (page.sourceRecords.length) {
        if (settings.readImages && pictureCount(page)) await collectPictures(page);
        else lastPictures = null;
        rememberLast(page.sourceRecords.at(-1), {});
      }
      ui.setNeeds(page.needsYou.length);
      const why = page.alreadyAnswered ? 'everything here is already answered' : 'no questions found on this page';
      report(why + (page.needsYou.length ? `, ${page.needsYou.length} left for you` : ''), 'info');
      return { hasNext: !!platform.nextButton(), summary: why, offer: why };
    }

    for (const rec of page.records) {
      if (rec.prepare) {
        try {
          await rec.prepare();
        } catch (err) {
          console.warn('[solverplug] could not read dropdown options', err);
        }
      }
    }

    let pictures = { images: [], pageImages: [] };
    if (settings.readImages) {
      const count = pictureCount(page);
      if (count) {
        report(`loading ${count} picture${count === 1 ? '' : 's'}…`, 'busy', { short: 'Pictures' });
        const scrollY = window.scrollY;
        pictures = await collectPictures(page);
        window.scrollTo({ top: scrollY });
      }
    } else {
      // pictures are switched off: answers that depend on one are guesses, so flag them
      for (const r of page.records) {
        if (unreadFormulas(r.item).length) r.formulaMissing = true;
        if (usableImages(r.item).length || PREVIOUS_REF.test(r.title)) r.pictureMissing = true;
      }
    }

    const asked = page.records.filter((r) => r.localAnswer == null);
    const questions = asked.map((r) => {
      const q = { id: r.id, type: r.type, question: r.title };
      if (r.previousText) q.previous_question = r.previousText;
      if (r.table) q.cost_table = r.table;
      if (r.pictureMissing || r.formulaMissing) q.missing_source = true;
      if (r.images) {
        q.images = r.images;
        if (r.title === NO_TEXT) q.question = `(the question is in the picture: ${r.images.join(', ')})`;
      }
      if (r.section) q.section = r.section;
      if (r.description) q.description = r.description;
      if (r.scale) q.scale = r.scale;
      if (r.other) q.other = true;
      if (r.options) q.options = r.options;
      if (r.rows) {
        q.rows = r.rows;
        q.columns = r.columns;
      }
      return q;
    });
    const n = page.records.length;
    const form = scrubProfile(settings, {
      title: platform.title(), description: platform.description(), pageImages: pictures.pageImages, earlier: earlierAnswers(page.records),
    });
    const sent = scrubProfile(settings, questions);
    let answers = {}, reasons = {}, unsure = [], needsTableReview = false, doubleChecked = 0, changed = [];
    if (sent.length) {
      report(`solving ${sent.length} question${sent.length === 1 ? '' : 's'}…`, 'busy', { short: 'Asking' });
      ({ answers = {}, reasons = {}, unsure = [], needsTableReview = false, doubleChecked = 0, changed = [] } = await requestAnswers({ questions: sent, form, images: pictures.images }));
    }
    // Your details are filled here and never sent anywhere.
    for (const r of page.records) {
      if (r.localAnswer == null) continue;
      answers[String(r.id)] = r.localAnswer;
      reasons[String(r.id)] = 'From your details in Settings.';
    }
    const guessIds = new Set(unsure.map(String));
    const changedIds = new Set(changed.map(String));
    let guesses = 0, rechecked = 0;
    if (!settings.readImages) lastPictures = null;
    rememberLast(page.sourceRecords.at(-1), answers);

    let filled = 0;
    let at = 0;
    for (const rec of page.records) {
      at++;
      report(`filling in ${at} of ${n}…`, 'busy', { progress: 0.85 + (0.15 * at) / n, short: `${at}/${n}` });
      const answer = answers[String(rec.id)];
      const question = rec.title === NO_TEXT ? '(picture question)' : rec.title;
      const shown = (res) => res.note || (typeof answer === 'string' ? answer : '');
      let res = { ok: false };
      if (answer !== null && answer !== undefined) {
        try {
          res = await rec.fill(answer);
        } catch (err) {
          console.warn('[solverplug] could not fill question', rec.id, err);
        }
      }
      if (res.ok) {
        filled++;
        if (rec.formulaMissing || rec.pictureMissing) {
          // the formula or picture couldn't be read, so this answer is a guess: always say so
          const what = rec.formulaMissing ? 'formula' : 'picture';
          // (Copy Page Diagnostics shows why a picture couldn't be loaded)
          rec.item.classList.add('sp-needs-you');
          addNote(rec.item, `${res.note || 'answered'}: a guess, the ${what} couldn't be read. check this one`, true, reasons[String(rec.id)]);
          markItem(rec.item, 'guess', shown(res), question, reasons[String(rec.id)]);
        } else if (changedIds.has(String(rec.id))) {
          // Double-check gave a different answer: the second one is filled, flagged so it gets checked
          rechecked++;
          addNote(rec.item, `${shown(res) || 'answered'}: changed on double-check, check this one`, true, reasons[String(rec.id)]);
          markItem(rec.item, 'guess', shown(res), question, reasons[String(rec.id)]);
        } else if (guessIds.has(String(rec.id))) {
          // DeepSeek said it was guessing: filled, but flagged so it gets checked
          guesses++;
          addNote(rec.item, `${res.note || 'answered'}: a guess, check this one`, true, reasons[String(rec.id)]);
          markItem(rec.item, 'guess', shown(res), question, reasons[String(rec.id)]);
        } else {
          if (settings.showNotes && res.note) addNote(rec.item, res.note, false, reasons[String(rec.id)]);
          markItem(rec.item, 'ok', shown(res), question, reasons[String(rec.id)]);
        }
      } else {
        rec.item.classList.add('sp-needs-you');
        const note = res.hint || (answer == null ? reasons[String(rec.id)] : '');
        if (note) addNote(rec.item, note, true);
        markItem(rec.item, 'you', res.hint ? 'Drag into the order shown on the form' : note, question);
      }
      await sleep(30);
    }

    // Answers the form refused ("must be at least 20 characters", "enter a number between 1 and 10"):
    // ask once more with the form's own message, then fill again.
    if (settings.apiKey.trim() && sent.length) {
      await sleep(400);
      const rejected = page.records.filter((r) => r.localAnswer == null && answers[String(r.id)] != null && validationError(r.item));
      if (rejected.length) {
        report(`fixing ${rejected.length} answer${rejected.length === 1 ? '' : 's'} the form didn't accept…`, 'busy', { short: 'Fixing' });
        const retry = rejected.map((r) => ({
          ...sent.find((q) => q.id === r.id),
          previous_answer: answers[String(r.id)],
          validation_error: validationError(r.item),
        }));
        let again = { answers: {}, reasons: {} };
        try {
          again = await requestAnswers({ questions: scrubProfile(settings, retry), form, images: pictures.images });
        } catch (err) {
          console.warn('[solverplug] retry failed', err);
        }
        for (const r of rejected) {
          const a = again.answers?.[String(r.id)];
          const question = r.title === NO_TEXT ? '(picture question)' : r.title;
          let res = { ok: false };
          if (a != null) {
            try {
              res = await r.fill(a);
            } catch (err) {
              console.warn('[solverplug] could not refill question', r.id, err);
            }
          }
          await sleep(300);
          all(r.item, '.sp-answer-note').forEach((note) => note.remove());
          const error = validationError(r.item);
          if (res.ok && !error) {
            answers[String(r.id)] = a;
            if (settings.showNotes && res.note) addNote(r.item, res.note, false, again.reasons?.[String(r.id)]);
            markItem(r.item, 'ok', res.note || String(a), question, again.reasons?.[String(r.id)]);
          } else {
            filled--;
            r.item.classList.add('sp-needs-you');
            addNote(r.item, `the form didn't accept this: ${error || 'check the answer'}`, true);
            markItem(r.item, 'you', error, question);
          }
        }
      }
    }
    saveHistory(page.records, answers);

    const left = all(document, '.sp-needs-you').length;
    const hasNext = !!platform.nextButton();
    const summary = `filled ${filled} of ${n}`;
    let msg = summary;
    if (doubleChecked) msg += `, ${doubleChecked} double-checked`;
    if (rechecked) msg += `, ${rechecked} changed on double-check`;
    if (guesses) msg += `, ${guesses} guess${guesses === 1 ? '' : 'es'} to check`;
    if (left) msg += `, ${left} left for you`;
    if (needsTableReview) msg += '. Review the highlighted cost-table questions.';
    else if (!hasNext) msg += '. last page, check it over and submit it yourself';
    report(msg, needsTableReview ? 'info' : 'done');
    ui.setNeeds(left);
    return { hasNext, summary, offer: `filled ${filled} of ${n} questions`, filled, total: n, pauseForReview: needsTableReview || (!settings.apiKey.trim() && left > 0) };
  }

  // Clicks a page button and waits for the page to change. Returns 'moved', 'unloading' (a full page
  // load: the new page carries on from sessionStorage) or 'stuck'.
  async function clickAndWait(btn) {
    const before = pageSignature();
    const changed = () => !unloading && pageSignature() !== before && platform.items().length > 0;
    btn.click();
    let moved = await waitFor(() => changed() || unloading, 2500);
    if (!moved) {
      pointerClick(btn);
      moved = await waitFor(() => changed() || unloading, 12000);
    }
    if (unloading) return 'unloading';
    if (!moved) return 'stuck';
    await sleep(600); // let the new page settle
    window.scrollTo({ top: 0 });
    return 'moved';
  }

  // Clicks Next and waits for the next page. On a full page load the new page picks up via CONTINUE_KEY.
  async function goNext() {
    const btn = platform.nextButton();
    if (!btn) {
      report('no next page button found, this looks like the last page', 'info');
      return false;
    }
    report('going to the next page…', 'busy', { short: 'Next page' });
    sessionStorage.setItem(CONTINUE_KEY, String(Date.now()));
    const result = await clickAndWait(btn);
    if (result === 'unloading') return false; // the new page takes over
    sessionStorage.removeItem(CONTINUE_KEY);
    if (result === 'stuck') {
      report("couldn't get to the next page, a required question might still be empty", 'error');
      return false;
    }
    return true;
  }

  /* ---------- backsweep: back through every page, fill anything missed, then return to the last page ---------- */

  // Fills only empty questions and propagates any request to pause for review.
  async function sweepCheckPage() {
    const settings = await getSettings();
    const page = scan({ ...settings, skipAnswered: true });
    if (!page.records.length) {
      page.needsYou.forEach((el) => {
        el.classList.add('sp-needs-you');
        markItem(el, 'you', '', itemTitle(el));
      });
      return { filled: 0 };
    }
    return fillPage({ onlyEmpty: true });
  }

  function saveSweep(state) {
    sessionStorage.setItem(SWEEP_KEY, JSON.stringify({ ...state, t: Date.now() }));
  }

  // state: { phase: 'back' | 'forward', pages, fixed }. arrived: just landed on a page (check it first).
  async function sweep(state = { phase: 'back', pages: 0, fixed: 0 }, arrived = false) {
    for (let step = 0; step < MAX_AUTO_PAGES * 2 + 2; step++) {
      if (arrived) {
        if (state.phase === 'back') state.pages++; // pages before the last one
        report(`backsweep: checking page (${state.phase === 'back' ? 'going back' : 'returning'})…`, 'busy', { short: 'Checking' });
        const result = await sweepCheckPage();
        if (result?.pauseForReview) {
          sessionStorage.removeItem(SWEEP_KEY);
          return;
        }
        state.fixed += result?.filled || 0;
      }
      arrived = true;
      let btn = null;
      if (state.phase === 'back') {
        btn = platform.backButton();
        if (!btn) state.phase = 'forward'; // reached the first page
      }
      if (state.phase === 'forward') {
        btn = platform.nextButton();
        if (!btn) break; // back on the last page
      }
      report(`backsweep: ${state.phase === 'back' ? 'going back a page' : 'heading back to the last page'}…`, 'busy', { short: 'Backsweep' });
      saveSweep(state);
      const result = await clickAndWait(btn);
      if (result === 'unloading') return; // the new page carries on
      sessionStorage.removeItem(SWEEP_KEY);
      if (result === 'stuck') {
        const where = state.phase === 'back' ? 'go back a page' : 'move forward, a required question might still be empty';
        report(`backsweep stopped: couldn't ${where}. filled ${state.fixed} missed answer${state.fixed === 1 ? '' : 's'}`, 'error');
        return;
      }
    }
    sessionStorage.removeItem(SWEEP_KEY);
    const left = all(document, '.sp-needs-you').length;
    const pages = state.pages + 1;
    let msg = `backsweep done: checked all ${pages} page${pages === 1 ? '' : 's'}, filled ${state.fixed} missed answer${state.fixed === 1 ? '' : 's'}`;
    if (left) msg += `, ${left} left for you`;
    report(`${msg}. last page, check it over and submit it yourself`, 'done');
    ui.setNeeds(left);
  }

  async function run({ advanceFirst = false, resumeSweep = null } = {}) {
    if (busy) return;
    busy = true;
    ui.setBusy(true);
    ui.hideOffer();
    try {
      if (resumeSweep) {
        await sweep(resumeSweep, true);
        return;
      }
      if (advanceFirst && !(await goNext())) return;
      for (let page = 0; page < MAX_AUTO_PAGES; page++) {
        const res = await fillPage();
        if (!res || res.pauseForReview) return;
        if (!res.hasNext) {
          // last page: go back over every page for anything missed, then come back here
          const { backsweep } = await getSettings();
          if (backsweep && platform.backButton()) {
            await sleep(700);
            await sweep();
          }
          return;
        }
        const { autoAdvance } = await getSettings();
        if (!autoAdvance) {
          ui.offerNext(`${res.offer}. Go to the next page and fill it?`);
          return;
        }
        report(`${res.summary}, moving to the next page…`, 'busy', { short: 'Next page' });
        await sleep(700);
        if (!(await goNext())) return;
      }
    } catch (err) {
      report(err.message || String(err), 'error');
    } finally {
      busy = false;
      if (!unloading) ui.setBusy(false);
    }
  }

  function diagnostics() {
    const page = scan(null);
    const count = (sel) => document.querySelectorAll(sel).length;
    const failed = platform.items().find((item) => {
      try {
        return platform.parseItem(item).skip;
      } catch {
        return true;
      }
    });
    const sample = (failed || platform.items()[0] || document.body).cloneNode(true);
    all(sample, 'script,style,svg,img').forEach((el) => el.remove());
    return JSON.stringify(
      {
        extension: `SolverPlug ${chrome.runtime.getManifest().version}`,
        platform: platform.name,
        page: location.origin + location.pathname,
        title: platform.title(),
        detected: page.detected,
        willSolve: page.records.map((r) => ({ type: r.type, title: r.title.slice(0, 80), options: r.options?.length ?? null, rows: r.rows?.length ?? null })),
        rankingMoveMethod: workingMoveMethod ? workingMoveMethod.name : null,
        needsYou: page.needsYou.length,
        nextButton: !!platform.nextButton(),
        counts: {
          listitem: count('[role="listitem"]'),
          questionItem: count('[data-automation-id="questionItem"]'),
          questionTitle: count('[data-automation-id="questionTitle"]'),
          heading: count('[role="heading"]'),
          radio: count('input[type="radio"],[role="radio"]'),
          checkbox: count('input[type="checkbox"],[role="checkbox"]'),
          listbox: count('[role="listbox"],[role="combobox"]'),
          textarea: count('textarea'),
          textInput: count('input[type="text"]'),
        },
        formulas: (() => {
          const found = outermost(all(document, MATH_SEL)).filter((el) => !el.matches('img') || mathAlt(el.getAttribute('alt')));
          return {
            count: found.length,
            read: found.slice(0, 5).map((el) => mathText(el).slice(0, 200)),
            html: found.slice(0, 2).map((el) => el.outerHTML.replace(/\s+/g, ' ').slice(0, 2500)),
          };
        })(),
        descriptions: page.records.slice(0, 5).map((r) => (r.description || '').slice(0, 200)),
        pictures: {
          onPage: page.sourceRecords.reduce((sum, r) => sum + usableImages(r.item).length, 0),
          lastFill: pictureLog.slice(0, 12),
        },
        sampleHtml: sample.outerHTML.replace(/\s+/g, ' ').slice(0, 6000),
        unsupportedHtml: page.needsYou.slice(0, 3).map((el) => {
          const copy = el.cloneNode(true);
          all(copy, 'script,style,svg,img').forEach((e) => e.remove());
          return copy.outerHTML.replace(/\s+/g, ' ').slice(0, 4000);
        }),
      },
      null,
      2,
    );
  }

  /* ================= floating assistant ================= */

  const CHECK_SVG_URL =
    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M4.4 8.3l2.3 2.3 4.9-5.1' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\")";
  const ALERT_SVG_URL =
    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M8 4.2v4.6' stroke='white' stroke-width='2' stroke-linecap='round'/%3E%3Ccircle cx='8' cy='11.6' r='1.15' fill='white'/%3E%3C/svg%3E\")";

  const PANEL_CSS = `
    :host { all: initial; }
    .root {
      --label: #1d1d1f; --secondary: rgba(60,60,67,.62); --tertiary: rgba(60,60,67,.34);
      --glass: rgba(250,250,252,.87); --edge: rgba(0,0,0,.1); --fill: rgba(118,118,128,.12); --fill2: rgba(118,118,128,.2);
      --blue: #4659bc; --blue-tint: rgba(0,122,255,.1); --green: #34c759; --red: #ff3b30; --orange: #ff9500;
      --ease: cubic-bezier(.32,.72,0,1); --spring: cubic-bezier(.34,1.4,.64,1);
      --p: 0; --ox: 100%; --oy: 100%;
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
      display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
      color: var(--label);
      font: 13.5px/1.4 -apple-system, BlinkMacSystemFont, "SolverPlug Inter", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      letter-spacing: -.006em; -webkit-font-smoothing: antialiased;
    }
    /* the corner it was dragged to */
    .root[data-corner^="t"] { top: 20px; bottom: auto; flex-direction: column-reverse; --oy: 0%; }
    .root[data-corner$="l"] { left: 20px; right: auto; align-items: flex-start; --ox: 0%; }
    @media (prefers-color-scheme: dark) {
      .root {
        --label: #f5f5f7; --secondary: rgba(235,235,245,.6); --tertiary: rgba(235,235,245,.3);
        --glass: rgba(30,30,32,.9); --edge: rgba(255,255,255,.12); --fill: rgba(118,118,128,.24); --fill2: rgba(118,118,128,.36);
        --blue: #657adb; --blue-tint: rgba(10,132,255,.2); --green: #30d158; --red: #ff453a; --orange: #ff9f0a;
      }
    }
    button { font: inherit; letter-spacing: inherit; }
    .glass {
      background: var(--glass);
      -webkit-backdrop-filter: blur(40px) saturate(190%); backdrop-filter: blur(40px) saturate(190%);
      box-shadow: 0 0 0 .5px var(--edge), 0 22px 50px -14px rgba(0,0,0,.34), 0 4px 14px rgba(0,0,0,.07);
    }
    .panel { width: min(304px, calc(100vw - 40px)); border-radius: 20px; overflow: hidden; transform-origin: var(--ox) var(--oy);
      animation: pop .6s var(--spring) both; transition: width .5s var(--ease), scale .35s var(--spring), box-shadow .35s var(--ease); }
    .panel[hidden], .toast[hidden], .offer[hidden], .jump[hidden] { display: none; }
    .panel.min { width: min(262px, calc(100vw - 40px)); }
    .root.dragging .panel { scale: 1.035; box-shadow: 0 0 0 .5px var(--edge), 0 34px 70px -16px rgba(0,0,0,.42), 0 6px 18px rgba(0,0,0,.1); }
    .root.dragging, .root.dragging * { cursor: grabbing !important; }

    .head { position: relative; display: flex; align-items: center; gap: 9px; padding: 12px 13px; background: linear-gradient(110deg,var(--blue-tint),transparent); cursor: grab; user-select: none; touch-action: none; }
    .glyph { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 7.5px;
      background: linear-gradient(145deg, #8789ce, #465393 74%);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.28), 0 3px 8px -2px rgba(42,108,246,.55); }
    .glyph svg { width: 15px; height: 15px; }
    .root.flash .glyph { animation: bounce .7s var(--spring); }
    .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 650; font-size: 14.5px; letter-spacing: -.02em; white-space: nowrap; }
    .count { padding: 3px 9px; border-radius: 999px; background: var(--fill); color: var(--secondary);
      font-size: 11.5px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums;
      transition: background .3s var(--ease), color .3s var(--ease); }
    .count .live { display: none; }
    /* collapsed into a pill, it still shows what's happening */
    .root.busy .panel.min .count, .root.flash .panel.min .count { color: var(--blue); background: var(--blue-tint); }
    .root.flash .panel.min .count { color: #fff; background: var(--green); }
    .root.busy .panel.min .count .n, .root.flash .panel.min .count .n { display: none; }
    .root.busy .panel.min .count .live, .root.flash .panel.min .count .live { display: inline; }
    .head::after { content: ""; position: absolute; left: 22px; right: 22px; bottom: 3px; height: 2.5px; border-radius: 2px;
      background: var(--blue); transform-origin: 0 50%; transform: scaleX(var(--p)); opacity: 0;
      transition: transform .6s var(--ease), opacity .3s var(--ease); }
    .root.busy .panel.min .head::after { opacity: 1; }
    .root.busy.indet .panel.min .head::after { transform: none; background: linear-gradient(90deg, transparent, var(--blue), transparent) -150% 0 / 45% 100% no-repeat;
      animation: sweep 1.4s var(--ease) infinite; }

    .icon { flex: none; display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 50%;
      background: var(--fill); color: var(--secondary); cursor: pointer; transition: transform .25s var(--spring), background .2s, color .2s; }
    .icon:hover { background: var(--fill2); color: var(--label); }
    .icon:active { transform: scale(.84); }
    .icon svg { width: 10px; height: 10px; transition: transform .5s var(--ease); }
    .panel.min .min-btn svg { transform: rotate(180deg); }

    .collapse { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .5s var(--ease), opacity .35s var(--ease); }
    .collapse > .inner { min-height: 0; overflow: hidden; }
    .panel.min .collapse { grid-template-rows: 0fr; opacity: 0; }
    .body { display: flex; flex-direction: column; gap: 10px; padding: 10px 13px 13px; }

    .status-row { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border-radius: 14px; background: var(--fill); }
    .status-col { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
    .status { display: block; color: var(--label); font-size: 13px; word-break: break-word; animation: fade .35s var(--ease); }
    .status::first-letter, .offer p::first-letter, .toast-text::first-letter { text-transform: uppercase; }
    .jump { display: inline-flex; align-items: center; gap: 4px; margin: 0 -6px; padding: 2px 6px; border: 0; border-radius: 7px; background: none;
      color: var(--blue); font-size: 12.5px; font-weight: 600; cursor: pointer; animation: fade .4s var(--ease) both; transition: background .2s; }
    .jump:hover { background: var(--blue-tint); }
    .jump svg { width: 9px; height: 9px; transition: transform .3s var(--spring); }
    .jump:hover svg { transform: translateX(2px); }
    .ind { position: relative; flex: none; width: 15px; height: 15px; margin-top: 1px; border-radius: 50%; background: var(--tertiary);
      -webkit-mask: radial-gradient(circle, #000 32%, transparent 34%); mask: radial-gradient(circle, #000 32%, transparent 34%); }
    [data-kind="busy"] .ind { background: conic-gradient(from 0deg, transparent 0 15%, var(--blue) 100%);
      -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.2px), #000 calc(100% - 1.8px));
      mask: radial-gradient(farthest-side, transparent calc(100% - 2.2px), #000 calc(100% - 1.8px)); animation: spin .75s linear infinite; }
    [data-kind="done"] .ind, [data-kind="error"] .ind { -webkit-mask: none; mask: none; animation: pop-in .5s var(--spring) both; }
    [data-kind="done"] .ind { background: var(--green); }
    [data-kind="error"] .ind { background: var(--red); }
    [data-kind="done"] .ind::after, [data-kind="error"] .ind::after { content: ""; position: absolute; inset: 0; background: ${CHECK_SVG_URL} center / 15px no-repeat; }
    [data-kind="done"] .ind::after { animation: draw .45s .15s var(--ease) both; }
    [data-kind="error"] .ind::after { background-image: ${ALERT_SVG_URL}; }
    [data-kind="error"] .status { color: var(--red); }

    .btn { position: relative; isolation: isolate; overflow: hidden; display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; height: 42px; padding: 0 16px;
      border: 0; border-radius: 13px; background: var(--blue); color: #fff; font-size: 14.5px; font-weight: 600; letter-spacing: -.012em;
      cursor: pointer; box-shadow: 0 6px 16px -7px var(--blue);
      transition: transform .22s var(--spring), filter .2s, opacity .2s, background .3s var(--ease), color .3s var(--ease); }
    .btn:hover:not(:disabled) { filter: brightness(1.07); }
    .btn:active:not(:disabled) { transform: scale(.97); }
    .btn:disabled { cursor: default; }
    /* progress fills the busy button from the left */
    .btn .bar { position: absolute; inset: 0; z-index: -1; transform-origin: 0 50%; transform: scaleX(var(--p)); background: rgba(255,255,255,.24);
      opacity: 0; transition: transform .6s var(--ease), opacity .4s var(--ease); }
    .btn.busy .bar { opacity: 1; }
    .root.indet .btn.busy .bar { transform: none; background: linear-gradient(100deg, transparent 10%, rgba(255,255,255,.26) 50%, transparent 90%) -150% 0 / 55% 100% no-repeat;
      animation: sweep 1.4s var(--ease) infinite; }
    .spin { display: none; width: 15px; height: 15px; border-radius: 50%; background: conic-gradient(from 0deg, transparent 0 15%, #fff 100%);
      -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.3px), #000 calc(100% - 1.9px));
      mask: radial-gradient(farthest-side, transparent calc(100% - 2.3px), #000 calc(100% - 1.9px)); animation: spin .75s linear infinite; }
    .btn.busy .spin { display: block; }
    /* one primary action at a time: while the next-page offer shows, Fill steps back */
    .body:has(.offer:not([hidden])) .fill { background: var(--fill); color: var(--blue); box-shadow: none; }

    .offer { padding: 12px; border-radius: 16px; background: var(--blue-tint); animation: rise .45s var(--ease) both; }
    .offer p { margin: 0 0 10px; font-size: 13px; font-weight: 500; }
    .offer .btn { height: 38px; font-size: 14px; border-radius: 11px; }

    .auto { display: flex; align-items: center; gap: 10px; padding: 2px 4px 0 4px; color: var(--secondary); font-size: 12.5px; cursor: pointer; }
    .auto span { flex: 1; }
    .switch { appearance: none; position: relative; flex: none; width: 40px; height: 24px; margin: 0; border-radius: 999px;
      background: var(--fill2); cursor: pointer; transition: background .3s var(--ease); }
    .switch::before { content: ""; position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: #fff;
      box-shadow: 0 3px 8px rgba(0,0,0,.15), 0 1px 1px rgba(0,0,0,.16); transition: transform .35s var(--spring); }
    .switch:checked { background: var(--green); }
    .switch:checked::before { transform: translateX(16px); }
    .switch:focus-visible, .btn:focus-visible, .icon:focus-visible, .jump:focus-visible { outline: 3px solid rgba(0,122,255,.45); outline-offset: 2px; }

    .toast { display: flex; align-items: flex-start; gap: 9px; max-width: 300px; padding: 11px 15px 11px 12px; border-radius: 18px;
      font-size: 13px; animation: rise .45s var(--spring) both; }
    .toast-text { display: block; }

    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes pop { from { opacity: 0; transform: scale(.9) translateY(8px); } }
    @keyframes pop-in { from { opacity: 0; transform: scale(.3); } }
    @keyframes draw { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
    @keyframes bounce { 30% { transform: scale(1.22) rotate(-6deg); } 60% { transform: scale(.94); } }
    @keyframes rise { from { opacity: 0; transform: translateY(8px); } }
    @keyframes fade { from { opacity: 0; } }
    @keyframes sweep { from { background-position: -150% 0; } to { background-position: 250% 0; } }
    @media (prefers-reduced-motion: reduce) {
      .panel, .offer, .toast, .status, .collapse, .switch::before, .btn, .icon svg, .ind, .ind::after, .glyph, .jump, .bar, .head::after { animation: none !important; transition: none; }
    }
  `;

  const GLYPH_SVG =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.6 8.4l2.8 2.8 6-6.4" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHEVRON_SVG =
    '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CHEVRON_RIGHT_SVG =
    '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CLOSE_SVG =
    '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3L3 9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const CORNERS = ['br', 'bl', 'tr', 'tl'];

  const ui = (() => {
    const host = document.createElement('div');
    host.id = 'solverplug-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${PANEL_CSS}</style>
      <div class="root" data-corner="br">
        <div class="toast glass" role="status" hidden><span class="ind"></span><span class="toast-text"></span></div>
        <div class="panel glass" hidden>
          <div class="head" title="Drag to move · click to collapse">
            <span class="glyph">${GLYPH_SVG}</span>
            <span class="name">SolverPlug</span><span class="count"><span class="n">0 Qs</span><span class="live"></span></span>
            <button class="icon min-btn" aria-expanded="true" title="Collapse" aria-label="Collapse">${CHEVRON_SVG}</button>
            <button class="icon close-btn" title="Hide (bring it back from the extension popup)" aria-label="Hide">${CLOSE_SVG}</button>
          </div>
          <div class="collapse"><div class="inner"><div class="body">
            <div class="status-row" data-kind="info"><span class="ind"></span><div class="status-col">
              <span class="status" role="status" aria-live="polite">ready</span>
              <button class="jump" hidden><span class="jump-text"></span>${CHEVRON_RIGHT_SVG}</button>
            </div></div>
            <button class="btn fill"><span class="bar"></span><span class="spin"></span><span class="label">Fill This Page</span></button>
            <div class="offer" hidden><p></p><button class="btn next"><span class="bar"></span><span class="spin"></span>Next Page &amp; Fill</button></div>
            <label class="auto"><span>Auto-advance to the next page</span><input type="checkbox" class="auto-box switch" /></label>
          </div></div></div>
        </div>
      </div>`;
    document.documentElement.appendChild(host);
    const $ = (sel) => shadow.querySelector(sel);
    const el = {
      root: $('.root'),
      panel: $('.panel'),
      head: $('.head'),
      n: $('.count .n'),
      live: $('.count .live'),
      statusRow: $('.status-row'),
      status: $('.status'),
      jump: $('.jump'),
      jumpText: $('.jump-text'),
      fill: $('.fill'),
      fillLabel: $('.fill .label'),
      offer: $('.offer'),
      offerText: $('.offer p'),
      next: $('.next'),
      auto: $('.auto-box'),
      toast: $('.toast'),
      toastText: $('.toast-text'),
    };
    let toastTimer = null;
    let flashTimer = null;
    let jumpAt = 0;
    const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

    // restarts a CSS entrance animation (new status text fades in)
    const replay = (node) => {
      node.style.animation = 'none';
      void node.offsetWidth;
      node.style.animation = '';
    };

    /* drag the panel anywhere; on release it springs to the nearest corner and stays there */
    let drag = null;
    let justDragged = false;
    el.head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      drag = { x: e.clientX, y: e.clientY, moving: false };
      el.head.setPointerCapture(e.pointerId);
    });
    el.head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moving && Math.hypot(dx, dy) < 5) return;
      drag.moving = true;
      el.root.classList.add('dragging');
      el.root.style.transform = `translate(${dx}px, ${dy}px)`;
    });
    const endDrag = () => {
      if (!drag) return;
      const moved = drag.moving;
      drag = null;
      if (!moved) return;
      justDragged = true; // the click that ends a drag shouldn't collapse the panel
      setTimeout(() => (justDragged = false), 0);
      el.root.classList.remove('dragging');
      const r = el.panel.getBoundingClientRect();
      const corner = (r.top + r.height / 2 < innerHeight / 2 ? 't' : 'b') + (r.left + r.width / 2 < innerWidth / 2 ? 'l' : 'r');
      moveTo(corner, true);
      chrome.storage.local.set({ assistantCorner: corner });
    };
    el.head.addEventListener('pointerup', endDrag);
    el.head.addEventListener('pointercancel', endDrag);

    function moveTo(corner, animate) {
      if (!CORNERS.includes(corner)) corner = 'br';
      if (corner === el.root.dataset.corner && !el.root.style.transform) return; // already there
      const before = el.root.getBoundingClientRect();
      el.root.style.transform = '';
      el.root.dataset.corner = corner;
      if (!animate || calm()) return;
      const after = el.root.getBoundingClientRect();
      el.root.animate(
        [{ transform: `translate(${before.left - after.left}px, ${before.top - after.top}px)` }, { transform: 'none' }],
        { duration: 650, easing: 'cubic-bezier(.3,1.3,.5,1)' },
      );
    }

    const setMinimized = (minimized) => {
      el.panel.classList.toggle('min', minimized);
      $('.collapse').inert = minimized;
      const toggle = $('.min-btn');
      toggle.setAttribute('aria-expanded', String(!minimized));
      toggle.title = minimized ? 'Expand' : 'Collapse';
      toggle.setAttribute('aria-label', toggle.title);
    };
    const toggleMin = () => setMinimized(!el.panel.classList.contains('min'));
    el.head.addEventListener('click', () => !justDragged && toggleMin());
    $('.min-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMin();
    });
    $('.close-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      chrome.storage.local.set({ showAssistant: false });
    });
    el.fill.addEventListener('click', () => run());
    el.next.addEventListener('click', () => run({ advanceFirst: true }));
    el.auto.addEventListener('change', () => chrome.storage.local.set({ autoAdvance: el.auto.checked }));
    // cycles through the questions left for you
    el.jump.addEventListener('click', () => {
      const left = all(document, '.sp-needs-you');
      if (!left.length) return;
      revealItem(left[jumpAt++ % left.length]);
    });

    return {
      setHidden(on) {
        host.style.visibility = on ? 'hidden' : '';
      },
      show(on) {
        el.panel.hidden = !on;
        if (on) el.toast.hidden = true;
      },
      setCorner(corner, animate = false) {
        moveTo(corner, animate);
      },
      setAuto(on) {
        el.auto.checked = on;
      },
      setCount(n) {
        el.n.textContent = `${n} Q${n === 1 ? '' : 's'}`;
      },
      setBusy(on) {
        el.fill.disabled = on;
        el.next.disabled = on;
        el.fill.classList.toggle('busy', on);
        el.next.classList.toggle('busy', on);
        el.root.classList.toggle('busy', on);
        el.fillLabel.textContent = on ? 'Working…' : 'Fill This Page';
        if (on) {
          el.root.style.setProperty('--p', '0');
          el.root.classList.remove('flash');
          this.setNeeds(0);
        }
      },
      setNeeds(n) {
        jumpAt = 0;
        el.jump.hidden = !n;
        el.jumpText.textContent = n === 1 ? 'Show me' : `Show me (${n})`;
      },
      offerNext(text) {
        el.offerText.textContent = text;
        el.offer.hidden = false;
        replay(el.offer);
      },
      hideOffer() {
        el.offer.hidden = true;
      },
      // extra: { progress: 0..1 (or null while it can't tell), short: a word or two for the collapsed pill }
      status(text, kind, extra = {}) {
        if (el.status.textContent !== text) {
          el.status.textContent = text;
          replay(el.status);
        }
        el.status.className = `status ${kind}`;
        el.statusRow.dataset.kind = kind;
        const progress = typeof extra.progress === 'number' ? Math.max(0, Math.min(1, extra.progress)) : null;
        el.root.classList.toggle('indet', kind === 'busy' && progress === null);
        if (progress !== null) el.root.style.setProperty('--p', progress.toFixed(3));
        if (kind === 'busy') el.live.textContent = extra.short || 'Working';
        if (kind === 'done') {
          el.root.style.setProperty('--p', '1');
          el.live.textContent = 'Done';
          el.root.classList.add('flash');
          clearTimeout(flashTimer);
          flashTimer = setTimeout(() => el.root.classList.remove('flash'), 3500);
        }
        if (kind === 'error') setMinimized(false); // never hide a problem in the pill
        if (!el.panel.hidden) return;
        // assistant hidden: show a small toast instead
        el.toastText.textContent = text;
        el.toast.dataset.kind = kind;
        if (el.toast.hidden) {
          el.toast.hidden = false;
          replay(el.toast);
        }
        clearTimeout(toastTimer);
        if (kind !== 'busy') toastTimer = setTimeout(() => (el.toast.hidden = true), 7000);
      },
    };
  })();

  // Scrolls a question into view and pulses it, so it's easy to spot.
  function revealItem(item) {
    if (!item) return;
    item.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    item.classList.remove('sp-flash');
    void item.offsetWidth;
    item.classList.add('sp-flash');
    setTimeout(() => item.classList.remove('sp-flash'), 1600);
  }

  function report(text, kind = 'info', extra = {}) {
    const progress = typeof extra.progress === 'number' ? extra.progress : null;
    lastStatus = { text, kind, progress };
    ui.status(text, kind, extra);
    chrome.runtime.sendMessage({ type: 'status', ...lastStatus }).catch(() => {});
  }

  function info() {
    const page = scan(null);
    ui.setCount(page.detected);
    return {
      platform: platform.name,
      title: platform.title(),
      count: page.detected,
      pageKind: pageKind(),
      busy,
      status: lastStatus,
      answers: answerList(),
    };
  }

  // What happened to each question on this page after a fill, for the popup.
  function answerList() {
    return platform
      .items()
      .filter((item) => item.dataset.spState)
      .map((item, i) => ({ i, q: item.dataset.spQ || itemTitle(item) || 'Question', a: item.dataset.spAnswer || '', why: item.dataset.spWhy || '', state: item.dataset.spState }));
  }

  /* ================= wiring ================= */

  getSettings().then((s) => {
    ui.show(s.showAssistant);
    ui.setAuto(s.autoAdvance);
    ui.setCorner(s.assistantCorner);
    ui.setCount(scan(null).detected);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.showAssistant) ui.show(changes.showAssistant.newValue !== false);
    if (changes.autoAdvance) ui.setAuto(!!changes.autoAdvance.newValue);
    if (changes.assistantCorner) ui.setCorner(changes.assistantCorner.newValue, true);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case 'get-info':
      case 'rescan':
        sendResponse(info());
        break;
      case 'fill':
        sendResponse({ started: !busy });
        run();
        break;
      case 'next-fill':
        sendResponse({ started: !busy });
        run({ advanceFirst: true });
        break;
      case 'diagnostics':
        sendResponse({ text: diagnostics() });
        break;
      case 'reveal':
        revealItem(platform.items().filter((item) => item.dataset.spState)[msg.i]);
        sendResponse({ ok: true });
        break;
      default:
        break;
    }
    return false;
  });

  // In the middle of a backsweep (Google Forms loads a whole new page on Back/Next): keep going.
  let sweepState = null;
  try {
    sweepState = JSON.parse(sessionStorage.getItem(SWEEP_KEY) || 'null');
  } catch {
    sweepState = null;
  }
  sessionStorage.removeItem(SWEEP_KEY);
  // Arrived here from "Next Page & Fill" (Google Forms loads a whole new page): keep going.
  const pending = Number(sessionStorage.getItem(CONTINUE_KEY) || 0);
  if (sweepState && Date.now() - sweepState.t < 60000) {
    sessionStorage.removeItem(CONTINUE_KEY);
    waitFor(() => platform.items().length > 0, 10000, 300).then((ready) => {
      if (ready) setTimeout(() => run({ resumeSweep: sweepState }), 400);
    });
  } else if (pending && Date.now() - pending < 60000) {
    sessionStorage.removeItem(CONTINUE_KEY);
    waitFor(() => platform.items().length > 0, 10000, 300).then((ready) => {
      if (ready) setTimeout(() => run(), 400);
    });
  }
})();
