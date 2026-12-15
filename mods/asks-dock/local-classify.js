// herdr-local: offline replacement for Agent Ask's model classifier (finished-turn messages).
// Pure module: no Herdr import, no exec, no network. Same result shape as the upstream
// classifier, so the upstream engine and normalize() take it unchanged.
//
// Rule: the message is a question for the person when its last paragraph (or the paragraph
// right before a trailing list) ends with "?". Courtesy offers ("let me know if…") are not
// questions. Options are the list items next to the question; "(recommended)" marks one.

const COURTESY = /^(?:[¿¡]\s*)?(?:let me know|feel free|if you(?:'d)? (?:like|want|need)|anything else|is there anything else|hope (?:this|that) helps|avísame|avisame|si quieres|si necesitas|cualquier (?:cosa|duda)|algo más|algo mas|¿algo más|necesitas algo más)/i;
const ITEM = /^\s*(?:(\d{1,2})[.)]|([a-h])[.)]|[-*•])\s+(.+?)\s*$/;
const RECOMMENDED = /\s*\((?:recommended|recomendad[oa])\)\s*/i;
const endsWithQuestion = (s) => /\?[\s*_`"')\]]*$/.test(s);
const clean = (s) => s.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

// Codex prints UI hints under its reply ("└ Tip: …"): not part of what the agent said.
const UI_NOISE = /^\s*(?:└\s*)?Tip:\s/;

function paragraphs(text) {
  return text.replace(/\r/g, "").split("\n").filter((l) => !UI_NOISE.test(l)).join("\n").split(/\n\s*\n/).map((p) => p.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim())).filter((p) => p.length);
}

function listItems(lines) {
  const items = lines.map((l) => ITEM.exec(l));
  return items.every(Boolean) ? items.map((m) => clean(m[3])) : null;
}

function asOptions(items) {
  let recommended = null;
  const options = items.map((label, i) => {
    if (RECOMMENDED.test(label)) { if (recommended === null) recommended = i; return label.replace(RECOMMENDED, " ").trim(); }
    return label;
  });
  return { options, recommended };
}

export function localClassify(message) {
  const paras = paragraphs(String(message ?? ""));
  if (!paras.length) return null;
  let qPara = paras[paras.length - 1], trailingList = null;
  // A trailing list of options under the question paragraph.
  const lastItems = listItems(qPara);
  if (lastItems && paras.length > 1 && !lastItems.every(endsWithQuestion)) {
    trailingList = lastItems;
    let i = paras.length - 2;
    // A short label between question and list ("Answers:", "Options:", "Opciones:").
    if (i > 0 && paras[i].length === 1 && /^[^?]{1,40}:\s*$/.test(paras[i][0])) i--;
    qPara = paras[i];
  }

  // Several numbered questions: every list item is itself a question.
  if (lastItems && lastItems.length > 1 && lastItems.every(endsWithQuestion)) {
    const questions = lastItems.map((text) => ({ text: text.slice(0, 160), options: [], recommended: null }));
    const head = paras.length > 1 ? clean(paras[paras.length - 2].join(" ")) : "";
    return { asks: true, kind: "QUESTION", question: (head || `${questions.length} questions`).slice(0, 160), options: [], questions, recommended: null, context: "", confidence: 0.7 };
  }

  const qLine = [...qPara].reverse().find((l) => endsWithQuestion(l));
  if (!qLine || qPara[qPara.length - 1] !== qLine && !listItems(qPara.slice(qPara.indexOf(qLine) + 1))) return { asks: false, kind: "UNCLEAR", question: "", options: [], questions: [], recommended: null, context: "", confidence: 0 };
  const question = clean(ITEM.test(qLine) ? ITEM.exec(qLine)[3] : qLine);
  if (COURTESY.test(question)) return { asks: false, kind: "UNCLEAR", question: "", options: [], questions: [], recommended: null, context: "", confidence: 0 };

  // Options: a trailing list paragraph, else list lines right after the question line.
  const inline = listItems(qPara.slice(qPara.indexOf(qLine) + 1));
  const { options, recommended } = asOptions(trailingList ?? (inline && inline.length ? inline : []));
  return { asks: true, kind: "QUESTION", question: question.slice(0, 160), options, questions: [], recommended, context: "", confidence: 0.7 };
}
