'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, albumKey, titleVariants, artistCandidates, selectReleaseGroup } = require('../src/matcher');

const group = (id, title, artists, extra = {}) => ({
  id,
  title,
  'primary-type': 'Album',
  'artist-credit': [artists].flat().map((name, i, all) => ({
    name, joinphrase: i < all.length - 1 ? '; ' : '', artist: { id: `artist-${name}`, name },
  })),
  ...extra,
});
const pick = (artist, title, groups) => selectReleaseGroup({ artist, title }, groups)?.releaseGroupId ?? null;

test('normalize', () => {
  assert.equal(normalize('Biréli Lagrène'), 'bireli lagrene');
  assert.equal(normalize('Mø, Æ & Œuvre Straße Đ Ł'), 'mo ae and oeuvre strasse d l');
  assert.equal(normalize('Moanin’'), 'moanin');
  assert.equal(normalize("  Sign 'O' the   Times! "), 'sign o the times');
  assert.equal(normalize('坂本龍一 ガ'), '坂本龍一 ガ');
  assert.notEqual(normalize('ガ'), normalize('カ'));
  assert.equal(normalize('!!!'), '!!!');
  assert.equal(normalize(' ÷ '), '÷');
  assert.equal(normalize(null), '');
  assert.equal(normalize(undefined), '');
});

test('albumKey', () => {
  assert.equal(albumKey({ artist: 'A / B', title: 'X' }), albumKey({ artist: 'B/A', title: 'x' }));
  assert.equal(albumKey({ artist: 'AC/DC', title: 'Back in Black' }), 'ac;dc|back in black');
  assert.equal(albumKey({ title: 'X' }), 'unknown|x');
  assert.equal(albumKey({ artist: '!!!', title: '!!!' }), '!!!|!!!');
});

test('titleVariants removes edition notes only', () => {
  assert.deepEqual(titleVariants('Abbey Road (Remastered)'), ['Abbey Road (Remastered)', 'Abbey Road']);
  assert.equal(titleVariants('X - 2011 Remaster [Deluxe Edition] (Bonus (CD 2))')[1], 'X');
  assert.equal(titleVariants('Moanin\' [1958]')[1], "Moanin'");
  assert.equal(titleVariants('X (Deluxe Version)')[1], 'X');
  assert.equal(titleVariants("1989 (Taylor's Version) [Deluxe]")[1], "1989 (Taylor's Version)");
  for (const title of [
    "1989 (Taylor's Version)", "1989 (Taylor's Version Deluxe)", 'X (Live)', 'X (Remix)', 'X (Acoustic)',
    'X (Demo)', 'X (Instrumental)', 'X - Live Deluxe Edition', 'X - Remastered (Live)', '(Deluxe)',
  ]) assert.deepEqual(titleVariants(title), [title]);
  assert.deepEqual(titleVariants('Bach: Goldberg Variations (Remastered)'), [
    'Bach: Goldberg Variations (Remastered)', 'Bach: Goldberg Variations',
    'Goldberg Variations (Remastered)', 'Goldberg Variations',
  ]);
  assert.deepEqual(titleVariants(undefined), []);
});

test('artistCandidates', () => {
  assert.deepEqual(artistCandidates('Earth, Wind & Fire'), ['Earth, Wind & Fire', 'Earth', 'Wind', 'Fire']);
  assert.deepEqual(artistCandidates('AC/DC'), ['AC/DC', 'AC', 'DC']);
  assert.deepEqual(artistCandidates('A feat. B/C with D'), ['A feat. B/C with D', 'A feat. B', 'C with D', 'A', 'B', 'C', 'D']);
  assert.deepEqual(artistCandidates(''), []);
});

test('both title and artist are necessary', () => {
  const groups = [group('1', 'Lemons', 'Ty Segall')];
  assert.equal(pick('Ty Segall', 'Lemons', groups), '1');
  assert.equal(pick('Somebody Else', 'Lemons', groups), null);
  assert.equal(pick('Ty Segall', 'Melted', groups), null);
  assert.equal(pick('Ty', 'Lemons', groups), null);
  assert.equal(pick('Ty Segall', 'Lemon', groups), null);
  assert.equal(pick('', 'Lemons', groups), null);
  assert.equal(pick('Ty Segall', '', [group('1', '', 'Ty Segall')]), null);
  assert.equal(pick('Ty Segall', 'Lemons', undefined), null);
});

test("Taylor's Version is a different album", () => {
  const groups = [group('old', '1989', 'Taylor Swift'), group('new', '1989 (Taylor’s Version)', 'Taylor Swift')];
  assert.equal(pick('Taylor Swift', '1989', groups), 'old');
  assert.equal(pick('Taylor Swift', "1989 (Taylor's Version)", groups), 'new');
  assert.equal(pick('Taylor Swift', "1989 (Taylor's Version)", [groups[0]]), null);
  assert.equal(pick('Taylor Swift', '1989', [groups[1]]), null);
});

test("Moanin' gives the first album, not the compilation", () => {
  const groups = [
    group('comp', "Moanin'", 'Art Blakey', { 'secondary-types': ['Compilation'], 'first-release-date': '2010', score: 100 }),
    group('1958', "Moanin'", 'Art Blakey', { 'first-release-date': '1958-10-30', score: 90 }),
    group('single', "Moanin'", 'Art Blakey', { 'primary-type': 'Single', 'first-release-date': '1950' }),
    group('undated', "Moanin'", 'Art Blakey'),
  ];
  assert.equal(pick('Art Blakey', 'Moanin’', groups), '1958');
  assert.equal(pick('Art Blakey', "Moanin'", [groups[2], groups[0]]), 'comp');
});

test('composer variant needs the composer in a credit', () => {
  const goldberg = group('g', 'Goldberg Variations', ['Johann Sebastian Bach', 'Murray Perahia']);
  const result = selectReleaseGroup({ artist: 'Murray Perahia', title: 'Bach: Goldberg Variations' }, [goldberg]);
  assert.deepEqual(result, {
    releaseGroupId: 'g',
    artistId: 'artist-Johann Sebastian Bach',
    artistName: 'Johann Sebastian Bach',
    title: 'Goldberg Variations',
    type: 'Album',
    firstReleaseDate: null,
  });
  assert.equal(pick('Murray Perahia', 'Mozart: Goldberg Variations', [goldberg]), null);
  assert.equal(pick('Murray Perahia', 'Bac: Goldberg Variations', [goldberg]), null);
  assert.equal(pick('Glenn Gould', 'Bach: Goldberg Variations', [goldberg]), null);
});

test('artists with separators', () => {
  assert.equal(pick('AC/DC', 'Back in Black', [group('a', 'Back in Black', 'AC/DC')]), 'a');
  assert.equal(pick('Earth, Wind & Fire', 'Spirit', [group('e', 'Spirit', 'Earth, Wind & Fire')]), 'e');
  assert.equal(pick('!!!', 'Myth Takes', [group('c', 'Myth Takes', '!!!')]), 'c');
  assert.equal(pick('!!!', 'Myth Takes', [group('c', 'Myth Takes', '???')]), null);
  assert.equal(pick('坂本龍一', '千のナイフ', [group('j', '千のナイフ', '坂本龍一')]), 'j');
  assert.equal(pick('坂本龍一', '音楽図鑑', [group('j', '千のナイフ', '坂本龍一')]), null);
  assert.equal(pick('A & B', 'Duo', [group('full', 'Duo', ['A', 'B'])]), 'full');
});

test('full artist wins over a part', () => {
  const groups = [group('part', 'Spirit', 'Earth'), group('full', 'Spirit', 'Earth, Wind & Fire')];
  assert.equal(pick('Earth, Wind & Fire', 'Spirit', groups), 'full');
});

test('Various Artists matches only Various Artists', () => {
  assert.equal(pick('Various Artists', 'Hits', [group('v', 'Hits', 'Various Artists')]), 'v');
  assert.equal(pick('Various Artists', 'Hits', [group('x', 'Hits', 'Various')]), null);
});

test('fuzzy titles', () => {
  const near = [group('f', 'The Colour of Spring', 'Talk Talk')];
  assert.equal(pick('Talk Talk', 'The Color of Spring', near), 'f');
  assert.equal(pick('Talk Talk & Friends', 'The Color of Spring', near), null);
  assert.equal(pick('Talk Talk', 'Spirits', [group('s', 'Spirit', 'Talk Talk')]), null);
  for (const [wanted, other] of [
    ['Greatest Hits Vol. 1', 'Greatest Hits Vol. 2'],
    ['Led Zeppelin III', 'Led Zeppelin II'],
    ['Back in Black', 'Black in Blue'],
  ]) assert.equal(pick('X', wanted, [group('n', other, 'X')]), null, wanted);
  const both = [group('fuzzy', 'The Colour of Spring', 'Talk Talk'), group('exact', 'The Color of Spring', 'Talk Talk', { 'primary-type': 'Single' })];
  assert.equal(pick('Talk Talk', 'The Color of Spring', both), 'exact');
});

test('missing optional fields', () => {
  const bare = { id: 'b', title: 'Lemons', 'artist-credit': [{ name: 'Ty Segall' }] };
  assert.deepEqual(selectReleaseGroup({ artist: 'Ty Segall', title: 'Lemons' }, [null, {}, { id: 'x' }, bare]), {
    releaseGroupId: 'b', artistId: null, artistName: 'Ty Segall', title: 'Lemons', type: null, firstReleaseDate: null,
  });
});

test('a removed year suffix must agree with the release date', () => {
  const dated = (date, title = 'Ray Charles') => [group('r', title, 'Ray Charles', date ? { 'first-release-date': date } : {})];
  const wanted = 'Ray Charles [1957]';
  for (const date of ['1956', '1957-06', '1958-12-31']) assert.equal(pick('Ray Charles', wanted, dated(date)), 'r', date);
  for (const date of ['1955', '1959', '1962', '']) assert.equal(pick('Ray Charles', wanted, dated(date)), null, date);
  assert.equal(pick('Ray Charles', 'Ray Charles [1957] (Remastered)', dated('1962')), null);
  assert.equal(pick('Ray Charles', 'Ray Charles (Remastered) - 1957', dated('1962')), null);
  assert.equal(pick('Ray Charles', 'Bach: Ray Charles [1957]', [group('r', 'Ray Charles', ['Bach', 'Ray Charles'], { 'first-release-date': '1962' })]), null);
  assert.equal(pick('Ray Charles', 'The Color of Spring [1957]', dated('1962', 'The Colour of Spring')), null);
  assert.equal(pick('Ray Charles', 'The Color of Spring [1957]', dated('1957', 'The Colour of Spring')), 'r');
  assert.equal(pick('Ray Charles', wanted, dated('', 'Ray Charles [1957]')), 'r');
  assert.equal(pick('Ray Charles', 'Live At The Apollo (Expanded Edition)', dated('2005', 'Live At The Apollo (1962)')), 'r');
});

// In each case the loser is better on every later ranking step.
test('each ranking step decides on its own', () => {
  const early = { 'first-release-date': '1950', score: 100 };
  const late = { 'first-release-date': '1990', score: 1 };
  const check = (artist, title, winner, loser) => {
    assert.equal(pick(artist, title, [winner, loser]), winner.id);
    assert.equal(pick(artist, title, [loser, winner]), winner.id);
  };
  const single = { ...late, 'primary-type': 'Single', 'secondary-types': ['Live'] };
  check('X', 'The Color of Spring',
    group('exact', 'The Color of Spring', 'X', single), group('fuzzy', 'The Colour of Spring', 'X', early));
  check('X', 'Spirit (Deluxe)',
    group('first', 'Spirit (Deluxe)', 'X', single), group('second', 'Spirit', 'X', early));
  check('A & B', 'Spirit',
    group('full', 'Spirit (Deluxe)', 'A & B', single), group('part', 'Spirit', 'A', early));
  check('X', 'Spirit',
    group('plain', 'Spirit', 'X', single), group('edition', 'Spirit (Deluxe)', 'X', early));
  check('X', 'The Color of Spring',
    group('plain', 'The Colour of Spring', 'X', single), group('edition', 'The Colour of Spring (Deluxe)', 'X', early));
  const types = ['Album', 'EP', 'Single', 'Broadcast'];
  for (let i = 1; i < types.length; i += 1) {
    check('X', 'Spirit',
      group('better', 'Spirit', 'X', { ...late, 'primary-type': types[i - 1], 'secondary-types': ['Live'] }),
      group('worse', 'Spirit', 'X', { ...early, 'primary-type': types[i] }));
  }
  check('X', 'Spirit',
    group('studio', 'Spirit', 'X', late), group('compilation', 'Spirit', 'X', { ...early, 'secondary-types': ['Compilation'] }));
  check('X', 'Spirit',
    group('older', 'Spirit', 'X', { ...early, score: 1 }), group('newer', 'Spirit', 'X', { ...late, score: 100 }));
  check('X', 'Spirit',
    group('high', 'Spirit', 'X', { score: 90 }), group('low', 'Spirit', 'X', { score: 80 }));
});
