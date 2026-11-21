/**
 * Split a guest's page name (one free-text field) into first name, last name
 * and prefix for export. Rules, in order:
 *   1. A title at the start (Mr, Ms, Dr, Prof, "Mr. & Mrs." ...) is removed and
 *      returned as `prefix`. Chinese titles at the end (先生, 女士 ...) likewise.
 *   2. Honours (JP, GBS, BBS, MH, PhD ...) are removed.
 *      "CHAN, Tai Man"            -> last CHAN
 *      "Tang Man Leung, Raymond"  -> last Tang
 *   3. Chinese names: the first character is the surname (two for 歐陽, 司徒 ...).
 *      Names with a space follow the order written ("淑怡 林" -> last 林).
 *      Mixed Chinese/English names use the English part.
 *   4. One word in CAPITALS that is a known surname is the last name ("Peter CHAN Tai Man").
 *   5. Otherwise the last word is the last name, keeping "Au Yeung", "Sze To" and
 *      particles ("De Bellis", "van Graffenried", "Al Nowais") together.
 *   6. A single word goes in first name.
 * Checked against guests whose first/last names were stored separately: staff
 * put the last word as the surname even for "Peter Chan Tai Man", so we do too.
 */

const CJK_CHAR = /[㐀-鿿豈-﫿]/;
const CJK_CHARS = /[㐀-鿿豈-﫿]+/g;

// Values match the guest form's Prefix select.
const PREFIX_KEYS: Record<string, string> = {
  mr: 'mr', mister: 'mr', mrs: 'mrs', ms: 'ms', miss: 'miss',
  dr: 'dr', doctor: 'dr', prof: 'prof', professor: 'prof', hon: 'hon', 'the hon': 'hon', ar: 'ar',
};

// "Hon" needs a dot or "The" in front: it is also a Cantonese given name.
const TITLE_AT_START = /^(the\s+hon\.?|hon\.|mrs\.?|mr\.?|ms\.?|miss\.?|mdm\.?|madam|dr\.?|doctor|prof\.?|professor|ar\.?|ir\.?|sir|dame|lady|lord|revd\.?|rev\.?)(?:\s+|$)/i;
const TITLE_JOIN = /^&\s*/;

const CHINESE_TITLES = {
  '先生': 'mr', '女士': 'ms', '小姐': 'miss', '太太': 'mrs', '夫人': 'mrs',
  '博士': 'dr', '醫生': 'dr', '医生': 'dr', '教授': 'prof',
};

const POSTNOMINALS = new Set([
  'JP', 'GBM', 'GBS', 'SBS', 'BBS', 'MH', 'SBM', 'BH', 'MBE', 'OBE', 'CBE', 'KBE', 'DBE',
  'PHD', 'DPHIL', 'ESQ', 'JR', 'SR', 'II', 'III', 'CPA', 'FCPA', 'CTA', 'MCC', 'FHKIA', 'RIBA', 'FRICS',
]);

const CHINESE_COMPOUND_SURNAMES = new Set([
  '歐陽', '欧阳', '司徒', '司馬', '司马', '諸葛', '诸葛', '上官', '東方', '东方', '尉遲', '尉迟',
  '皇甫', '公孫', '公孙', '慕容', '令狐', '夏侯', '長孫', '长孙', '澹臺', '澹台', '西門', '西门',
]);

// Top Chinese surnames (traditional and simplified), to read "兵 周" vs "张 树".
const CHINESE_SURNAMES = new Set([...`
  王李張张劉刘陳陈楊杨黃黄趙赵吳吴周徐孫孙馬马朱胡郭何高林羅罗鄭郑梁謝谢宋唐許许韓韩馮冯鄧邓曹彭曾蕭萧田董
  袁潘于蔣蒋蔡余杜葉叶程蘇苏魏呂吕丁任沈姚盧卢姜崔鍾钟譚谭陸陆汪范金石廖賈贾夏韋韦付方白鄒邹孟熊秦邱江尹薛
  閻阎段雷侯龍龙史陶黎賀贺顧顾毛郝龔龚邵萬万錢钱嚴严覃武戴莫孔向湯汤區区麥麦岑關关伍勞劳甘溫温游莊庄鄺邝
  倪房尤冼樊翁柯古
`.replace(/\s/g, '')]);

const NAME_PARTICLES = new Set(['de', 'del', 'della', 'der', 'den', 'van', 'von', 'da', 'di', 'do', 'dos', 'das', 'du', 'le', 'la', 'al', 'el', 'bin', 'binti', 'ter', 'ten', 'st', 'st.', 'mac']);

const LATIN_COMPOUND_SURNAMES = new Set([
  'au yeung', 'au yang', 'ou yang', 'ou yeung', 'auyeung', 'sze to', 'see to', 'si to',
  'si ma', 'sze ma', 'chu ko', 'sheung kwan', 'tung fong',
]);

// Common romanised Chinese surnames (Cantonese, pinyin, Wade-Giles, Hokkien).
// Syllables that are far more often given names (Man, Wai, Ming, Po ...) are left out.
const SURNAMES = new Set(`
  au bao cai cao chai chak cham chan chang chao chau chen cheng cheuk cheung chia chiang chien chin ching chiu
  cho choi chong chou chow chu chua chuang chui chun chung dai deng ding dong du fan fang fei feng fok fong
  foo fu fung gan gao goh gu guan guo han hau he heng ho hon hong hou hsieh hsu hu hua huang hui hung ip
  jiang jin kam kan kao keung khoo ko koh kong koo ku kung kuo kwan kwok kwong lai lam lau law lee leong
  leung li liang liao lim lin ling liu lo loh lok lou low lu lui lum luk lung luo ma mai mak mao mo mok mui
  ng ngai ngan ngo ong ou pan pang pao pau peng poon pun qian qiu seto shao shek shen shi shiu shum sin sit
  siu so song su suen sun sung sze szeto tai tam tan tang tao tay teo tin to toh tong tsai tsang tsao tse
  tso tsoi tsui tung wan wang wee wei wen wong woo wu xia xiao xie xu xue yam yan yang yap yau ye yeh yeoh
  yeung yi yim yin yip yiu yu yuan yue yuen yung zeng zhang zhao zheng zhou zhu zou
`.trim().split(/\s+/));

function clean(value: unknown) {
  return String(value ?? '').replace(/undefined/g, '').replace(/\s+/g, ' ').trim();
}

const bare = (word: string) => word.replace(/[.,]/g, '').toUpperCase();
const isPostnominal = (word: string) => POSTNOMINALS.has(bare(word));
const isAllCaps = (word: string) => /^[A-Z][A-Z'-]+$/.test(word);
const isSurname = (word: string) => SURNAMES.has(word.toLowerCase());

function stripTitles(name: string) {
  const titles: string[] = [];
  // "Mrs . Adrian" -> "Mrs. Adrian"
  let rest = name.replace(/^((?:[A-Za-z]+\.?\s*&\s*)?[A-Za-z]{2,4})\s+\.(?=\s)/, '$1.');
  for (;;) {
    const match = rest.match(TITLE_AT_START);
    if (!match || match[0].length === rest.length) break; // never strip the whole name
    titles.push(match[1]);
    rest = rest.slice(match[0].length).replace(TITLE_JOIN, () => {
      titles.push('&');
      return '';
    });
  }
  // a dangling "&" means it joined two titles ("Mr. & Mrs."); keep it in the prefix only
  let prefix = '';
  if (titles.length === 1) {
    const key = titles[0].toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
    prefix = PREFIX_KEYS[key] || titles[0];
  } else if (titles.length > 1) {
    prefix = titles.join(' ').replace(/\s+&\s+/g, ' & ');
  }
  return {rest, prefix};
}

function splitChinese(name: string) {
  let prefix = '';
  let rest = name.replace(/[,，]/g, ' ').trim();
  for (const [title, key] of Object.entries(CHINESE_TITLES)) {
    if (rest.endsWith(title) && rest.length > title.length) {
      rest = rest.slice(0, -title.length).trim();
      prefix = key;
      break;
    }
  }

  // transliterated foreign names: 朱塞皮娜·坎尼扎罗
  if (rest.includes('·')) {
    const parts = rest.split('·').map(clean).filter(Boolean);
    return {first_name: parts.slice(0, -1).join('·'), last_name: parts.at(-1) || '', prefix};
  }

  const tokens = rest.split(' ').filter(Boolean);
  if (tokens.length >= 2) {
    const head = tokens[0];
    const tail = tokens.at(-1)!;
    // written given name first: "淑怡 林"
    // names with a space were mostly typed first-then-last ("兵 周"); trust a
    // known surname at the front only when the end is not one ("张 树")
    const known = (token: string) => CHINESE_SURNAMES.has(token) || CHINESE_COMPOUND_SURNAMES.has(token);
    const headIsSurname = known(head) && !known(tail) && head.length <= tail.length;
    if (headIsSurname) return {first_name: tokens.slice(1).join(' '), last_name: head, prefix};
    return {first_name: tokens.slice(0, -1).join(' '), last_name: tail, prefix};
  }

  const whole = tokens[0] || '';
  // "陳先生": a lone character after a title is the surname
  if (whole.length < 2) return prefix ? {first_name: '', last_name: whole, prefix} : {first_name: whole, last_name: '', prefix};
  if (CHINESE_COMPOUND_SURNAMES.has(whole)) return {first_name: '', last_name: whole, prefix};
  const surnameLength = CHINESE_COMPOUND_SURNAMES.has(whole.slice(0, 2)) ? 2 : 1;
  return {first_name: whole.slice(surnameLength), last_name: whole.slice(0, surnameLength), prefix};
}

function stripPostnominals(part: string, wholePart: boolean) {
  const words = part.split(' ').filter(Boolean);
  if (wholePart) {
    const kept = words.filter(word => !isPostnominal(word));
    // a part made only of short capitals that are not surnames ("CTA MCC") is honours too
    if (kept.length && kept.every(word => /^[A-Z]{2,5}$/.test(bare(word)) && word === word.toUpperCase() && !isSurname(word))) return '';
    return kept.join(' ');
  }
  while (words.length > 1 && isPostnominal(words.at(-1)!)) words.pop();
  return words.join(' ');
}

function splitWords(name: string) {
  let words = name.split(' ').filter(Boolean);
  let trailing = '';
  // a nickname in brackets at the end stays with the first name: "Thomas Lau (Linda)"
  const bracket = name.match(/\s*([(（][^()（）]*[)）])$/);
  if (bracket && bracket.index! > 0) {
    trailing = bracket[1];
    words = name.slice(0, bracket.index).split(' ').filter(Boolean);
  }
  while (words.length > 1 && isPostnominal(words.at(-1)!)) words.pop();

  const withTrailing = (first: string) => clean(`${first} ${trailing}`);
  const split = (lastIndexes: number[]) => {
    const last = lastIndexes.map(i => words[i]).join(' ');
    const first = words.filter((_, i) => !lastIndexes.includes(i)).join(' ').replace(/,$/, '');
    return {first_name: withTrailing(first), last_name: last};
  };

  if (words.length === 0) return {first_name: trailing, last_name: ''};
  if (words.length === 1) return {first_name: withTrailing(words[0]), last_name: ''};

  const n = words.length;
  if (n >= 3 && LATIN_COMPOUND_SURNAMES.has(`${words[n - 2]} ${words[n - 1]}`.toLowerCase())) return split([n - 2, n - 1]);

  // one known surname in CAPITALS: "Peter CHAN Tai Man", "LAM Mccartney Kam Leng"
  if (!isAllCaps(words[n - 1])) {
    const caps = words.map((word, i) => (isAllCaps(word) && isSurname(word) ? i : -1)).filter(i => i >= 0);
    if (caps.length === 1) return split(caps);
  }

  // particles stay with the surname: "Vincenzo De Bellis", "Hussain Al Nowais"
  let start = n - 1;
  while (start > 1 && NAME_PARTICLES.has(words[start - 1].toLowerCase())) start--;
  return split(Array.from({length: n - start}, (_, i) => start + i));
}

function splitLatin(name: string) {
  const parts = name.split(',').map(clean).filter(Boolean)
    .map((part, i) => stripPostnominals(part, i > 0))
    .filter(Boolean);
  if (parts.length === 0) return {first_name: '', last_name: ''};
  if (parts.length === 1) return splitWords(parts[0]);

  if (parts.length === 2) {
    const [a, b] = parts;
    const aWords = a.split(' ');
    const bWords = b.split(' ');
    // "CHAN, Tai Man"
    if (aWords.length === 1 && isAllCaps(a) && isSurname(a)) return {first_name: b, last_name: a};
    // "Tang Man Leung, Raymond", "LUI Yiu Tung, Francis"
    if (aWords.length >= 2 && bWords.length === 1 && (isSurname(aWords[0]) || isAllCaps(aWords[0]))) {
      return {first_name: `${aWords.slice(1).join(' ')}, ${b}`, last_name: aWords[0]};
    }
  }
  return splitWords(parts.join(', '));
}

export function splitGuestName(rawName: unknown): { first_name: string; last_name: string; prefix: string } {
  const name = clean(rawName);
  if (!name) return {first_name: '', last_name: '', prefix: ''};

  if (CJK_CHAR.test(name)) {
    // mixed "黃子峰 Wong Tsz Fung, Samuel": use the English part
    const latin = clean(name.replace(CJK_CHARS, ' ').replace(/[·（）]/g, ' '));
    if (latin.split(' ').filter(word => /[A-Za-z]{2,}/.test(word)).length >= 2) return splitGuestName(latin);
    if (!/[A-Za-z]/.test(latin)) return splitChinese(name);
    // a lone English word next to a Chinese name stays with the first name
    const chinese = splitChinese(clean(name.replace(/[A-Za-z][A-Za-z.'-]*/g, ' ')));
    return {...chinese, first_name: clean(`${chinese.first_name} ${latin}`)};
  }

  const {rest, prefix} = stripTitles(name);
  const result = splitLatin(rest);
  let first = clean(result.first_name).replace(/[\s,&]+$/, '');
  let last = clean(result.last_name);
  // "Ms. Xu": a lone word after a title is the surname
  if (prefix && !last && !first.includes(' ')) [first, last] = ['', first];
  return {first_name: first, last_name: last, prefix};
}
