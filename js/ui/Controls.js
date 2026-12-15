/**
 * AANALOG STUDIO — Tactile Retro Camera Hardware Widgets
 *
 *  - createSection()       : Clean hairline-separated firmware section
 *  - createDetentSlider()  : Recessed groove fader with glowing amber fill bar (--pct),
 *                            machined aluminum thumb, crisp tabular readout & instant ↺ reset
 *  - createToggleSwitch()  : Real mechanical pill toggle switch with smooth travel & LED glow
 *  - createSegmentedBank() : Crisp inverted-block camera mode selector
 */
import { h } from './dom.js';

export function createSection(title, badge = null, children = []) {
  return h(
    'section',
    { class: 'fw-section' },
    h(
      'div',
      { class: 'fw-section__head' },
      h('span', { class: 'fw-section__title' }, title),
      badge ? h('span', { class: 'fw-section__badge' }, badge) : null
    ),
    ...children
  );
}

export function createDetentSlider({
  label,
  min,
  max,
  step = 0.05,
  defaultValue = 0,
  value,
  format = (v) => v.toFixed(2),
  onChange,
  onReset = null,
  audio = null,
}) {
  const valEl = h('span', { class: 'detent__value' }, format(value));
  const fillEl = h('div', { class: 'detent__fill' });

  const rstBtn = h(
    'button',
    {
      type: 'button',
      class: 'detent__rst',
      title: `Reset ${label} to ${format(defaultValue)}`,
      onClick: () => {
        audio?.playSwitchDetent(1.15);
        input.value = String(defaultValue);
        updateUI(defaultValue);
        if (onReset) onReset(defaultValue);
        else onChange?.(defaultValue);
      },
    },
    'Reset'
  );

  const input = h('input', {
    type: 'range',
    class: 'detent__input',
    min: String(min),
    max: String(max),
    step: String(step),
    value: String(value),
    'aria-label': label,
  });

  const span = Math.max(1e-6, max - min);
  const defPct = ((defaultValue - min) / span) * 100;
  const defMark = h('span', {
    class: 'detent__default-mark',
    style: { left: `calc(${defPct.toFixed(2)}% - 0.75px)` },
  });

  let lastDetentIdx = Math.round(value / step);

  const updateUI = (v) => {
    const pct = Math.max(0, Math.min(100, ((v - min) / span) * 100));
    fillEl.style.setProperty('--pct', `${pct.toFixed(2)}%`);
    valEl.textContent = format(v);
    const dirty = Math.abs(v - defaultValue) > step * 0.45;
    rstBtn.classList.toggle('is-dirty', dirty);
  };

  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    const idx = Math.round(v / step);
    if (idx !== lastDetentIdx) {
      lastDetentIdx = idx;
      if (Math.abs(v - defaultValue) < step * 0.5) audio?.playSwitchDetent(1.3);
    }
    updateUI(v);
    onChange?.(v);
  });

  updateUI(value);

  const root = h(
    'div',
    { class: 'detent' },
    h(
      'div',
      { class: 'detent__row' },
      h('span', { class: 'detent__label' }, label),
      h('div', { class: 'detent__right' }, valEl, rstBtn)
    ),
    h('div', { class: 'detent__track-wrap' }, h('div', { class: 'detent__groove' }, fillEl), defMark, input)
  );

  return {
    el: root,
    setValue(v) {
      if (document.activeElement !== input) input.value = String(v);
      updateUI(v);
    },
  };
}

export function createToggleSwitch({ label, sub = '', checked = false, variant = 'amber', onChange, audio = null }) {
  const btn = h(
    'button',
    {
      type: 'button',
      class: `hw-toggle${variant !== 'amber' ? ` hw-toggle--${variant}` : ''}${checked ? ' is-on' : ''}`,
      'aria-pressed': String(!!checked),
      onClick: () => {
        const next = !btn.classList.contains('is-on');
        audio?.playSwitchDetent(next ? 1.15 : 0.85);
        setChecked(next);
        onChange?.(next);
      },
    },
    h(
      'span',
      { class: 'hw-toggle__info' },
      h('span', { class: 'hw-toggle__label' }, label),
      sub ? h('span', { class: 'hw-toggle__sub' }, sub) : null
    ),
    h('span', { class: 'hw-switch' }, h('span', { class: 'hw-switch__knob' }))
  );

  const setChecked = (val) => {
    const on = !!val;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-pressed', String(on));
  };

  return { el: btn, setChecked };
}

export function createSegmentedBank({ options, value, onChange, audio = null }) {
  const buttons = new Map();
  const root = h(
    'div',
    { class: `seg-bank${options.length > 4 ? ' seg-bank--wrap' : ''}`, role: 'radiogroup' },
    ...options.map((opt) => {
      const btn = h(
        'button',
        {
          type: 'button',
          class: `seg-btn${opt.value === value ? ' is-active' : ''}`,
          role: 'radio',
          'aria-checked': String(opt.value === value),
          onClick: () => {
            if (btn.classList.contains('is-active')) return;
            audio?.playSwitchDetent(1.05);
            setValue(opt.value);
            onChange?.(opt.value);
          },
        },
        opt.label
      );
      buttons.set(opt.value, btn);
      return btn;
    })
  );

  const setValue = (val) => {
    for (const [k, b] of buttons) {
      const active = k === val;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    }
  };

  return { el: root, setValue };
}
