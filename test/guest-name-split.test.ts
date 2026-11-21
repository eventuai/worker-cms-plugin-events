import assert from 'node:assert/strict';
import { test } from 'vitest';

import { splitGuestName } from '../src/guest-name-split';

const check = (name: string, first: string, last: string, prefix = '') =>
  assert.deepEqual(splitGuestName(name), { first_name: first, last_name: last, prefix }, name);

test('last word is the last name; a single word is the first name', () => {
  check('John Smith', 'John', 'Smith');
  check('Philip Lawrence Kadoorie', 'Philip Lawrence', 'Kadoorie');
  check('Owen C.Y. Law', 'Owen C.Y.', 'Law');
  check('Madonna', 'Madonna', '');
  check('', '', '');
});

test('titles at the start become the prefix', () => {
  check('Ms. Susanna Kanjanapas', 'Susanna', 'Kanjanapas', 'ms');
  check('Mr Sachil Dagur', 'Sachil', 'Dagur', 'mr');
  check('Prof. William Shum', 'William', 'Shum', 'prof');
  check('Mr. & Mrs. James Cheng', 'James', 'Cheng', 'Mr. & Mrs.');
  check('Mr. & Mrs . Adrian Cheng (Jennifer)', 'Adrian (Jennifer)', 'Cheng', 'Mr. & Mrs.');
  check('Ms. Xu', '', 'Xu', 'ms');
  // "Hon" without a dot is a given name, not a title
  check('Hon Wai Leong', 'Hon Wai', 'Leong');
  check('Hon. Regina Ip', 'Regina', 'Ip', 'hon');
});

test('honours are dropped', () => {
  check('Christopher Cheng GBS, JP', 'Christopher', 'Cheng');
  check('Mohamed D. Butt, MH', 'Mohamed D.', 'Butt');
  check('Vincent, JP Fung', 'Vincent', 'Fung');
  check('Sally McKay, CTA MCC', 'Sally', 'McKay');
  check('Chi Keung, Donald, Tong, GBS, JP', 'Chi Keung, Donald', 'Tong');
});

test('comma forms: surname first, and Chinese order with an English name', () => {
  check('CHAN, Tai Man', 'Tai Man', 'CHAN');
  check('Tang Man Leung, Raymond', 'Man Leung, Raymond', 'Tang');
  check('LUI Yiu Tung, Francis', 'Yiu Tung, Francis', 'LUI');
  check('Leo, Tak Long Wong', 'Leo, Tak Long', 'Wong');
});

test('a known surname in capitals is the last name', () => {
  check('Peter CHAN Tai Man', 'Peter Tai Man', 'CHAN');
  check('LAM Mccartney Kam Leng', 'Mccartney Kam Leng', 'LAM');
  check('Wilfred KP WONG', 'Wilfred KP', 'WONG');
  // capitals that are not a known surname, or a name in all capitals, use the last word
  check('DAVID Leung', 'DAVID', 'Leung');
  check('VANESSA CHOW', 'VANESSA', 'CHOW');
});

test('HK names without capitals keep the last word, as staff stored them', () => {
  check('Peter Chan Tai Man', 'Peter Chan Tai', 'Man');
  check('Ka Ho Lau', 'Ka Ho', 'Lau');
});

test('compound surnames and particles stay together', () => {
  check('May Au Yeung', 'May', 'Au Yeung');
  check('Vincenzo De Bellis', 'Vincenzo', 'De Bellis');
  check('H.E. Hussain Al Nowais', 'H.E. Hussain', 'Al Nowais');
  check('Marc Meister van Graffenried', 'Marc Meister', 'van Graffenried');
});

test('a nickname in brackets stays with the first name', () => {
  check('Mr. & Mrs. Thomas Lau (Linda)', 'Thomas (Linda)', 'Lau', 'Mr. & Mrs.');
  check('Carolyn (Carrie) Seto', 'Carolyn (Carrie)', 'Seto');
});

test('Chinese names', () => {
  check('陳大文', '大文', '陳');
  check('歐陽娜娜', '娜娜', '歐陽');
  check('司徒', '', '司徒');
  check('陳先生', '', '陳', 'mr');
  check('黃美玲女士', '美玲', '黃', 'ms');
  // written with a space: follow the order unless only the front is a surname
  check('淑怡 林', '淑怡', '林');
  check('兵 周', '兵', '周');
  check('张 树', '树', '张');
  check('朱塞皮娜·坎尼扎罗', '朱塞皮娜', '坎尼扎罗');
});

test('mixed Chinese and English names use the English part', () => {
  check('王如茵 Irene Wong', 'Irene', 'Wong');
  check('黄子峰\nWong Tsz Fung, Samuel', 'Tsz Fung, Samuel', 'Wong');
  check('陳大文 Peter', '大文 Peter', '陳');
});
