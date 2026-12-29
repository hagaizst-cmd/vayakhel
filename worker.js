// Analysis runs here so the screen stays responsive on the phone.
import { features, analyze, analyzeLong } from './dsp.js';

const refs = new Map();   // section id -> teacher features

self.onmessage = e => {
  const m = e.data;
  try {
    if (m.type === 'ref') {
      if (!refs.has(m.id)) refs.set(m.id, features(m.pcm));
      self.postMessage({ type: 'ref', id: m.id, rid: m.rid });
    } else if (m.type === 'analyze') {
      const ref = refs.get(m.id);
      if (!ref) throw new Error('no ref');
      const r = analyze(m.pcm, ref, m.units, { sensitivity: m.sens, soundThr: m.sT, melThr: m.mT });
      self.postMessage({ type: 'result', rid: m.rid, r });
    } else if (m.type === 'analyzeLong') {
      const ref = refs.get(m.id);
      if (!ref) throw new Error('no ref');
      const r = analyzeLong(m.pcm, ref, m.groups, { sensitivity: m.sens, soundThr: m.sT, melThr: m.mT });
      self.postMessage({ type: 'result', rid: m.rid, r });
    }
  } catch (err) {
    self.postMessage({ type: 'error', rid: m.rid, msg: String(err && err.message || err) });
  }
};
