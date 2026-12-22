// Texts in the app's language, without the SDK import so that layout.js also loads outside the page. The SDK sets the document's language before this file runs.
/** `t({ ko: '저장', en: 'Save' })` */
export const t = ({ ko, en }) => (globalThis.document?.documentElement?.lang || 'ko').startsWith('ko') ? ko : en
/** An English count: `count(1, 'region')` is "1 region", `count(2, 'region')` "2 regions". */
export const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
