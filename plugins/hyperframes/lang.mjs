// Texts in the app's language, for the files the page and the server module share (the SDK is not there in the server or in tests).
// The page: the SDK sets the document's language before this file runs. The server: `languageFrom` reads the request it is answering.
let language = () => globalThis.document?.documentElement?.lang || 'ko'
export const languageFrom = read => { language = () => read() || 'ko' }
/** `t({ ko: '저장', en: 'Save' })` */
export const t = ({ ko, en }) => language().startsWith('ko') ? ko : en
/** An English count: `count(1, 'cut')` is "1 cut", `count(2, 'cut')` "2 cuts". */
export const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
