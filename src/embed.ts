// The words and tags other sites show when someone links to Variantak.
import { imageSize, type Scene } from './board-image.js';
import { type Color, initialState, normalizeSettings, type Settings, type Side, type State } from './rules.js';
import { resultText } from './timeline.js';

export type Embed = { title: string; description: string; image: string; imageAlt: string };
type EmbedGame = {
  settings: Settings;
  status: 'open' | 'live' | 'finished';
  players: Partial<Record<Color, string>>;
  result?: State['result'];
};

const tagline =
  'Play Tak and its stranger variants: fog of war, wraparound boards, a duck in the way, or everyone moving at once. No sign-up needed.';
const pages: Record<string, [title: string, description: string]> = {
  '/new': ['Start a game of Tak', 'Pick a board, mix in some variants, and send a friend the link. No sign-up needed.'],
  '/history': ['Finished games', 'Replay finished games of Tak and its variants, move by move.'],
  '/sandbox': ['Tak sandbox', 'A practice board in your browser. Try out moves and variants on your own.'],
};
export const pageEmbed = (path: string): Omit<Embed, 'image' | 'imageAlt'> => {
  const [title, description] = pages[path] ?? ['Variantak', tagline];
  return { title, description };
};

/** A won game that shows off a few variants, for every page that has no board of its own. */
export function showcase(): Scene {
  const side = { duck: true, caps: 2 };
  const settings = normalizeSettings({
    size: 6,
    holes: ['a6', 'f1'],
    sides: { W: side, B: side },
    tps: 'x,2,x,1,2,x/x2,2S,211,x,2/2,12C,x,1,D,x/1,1,121C,1221,x,2/x,2,1S,1,1,1/x,2,x2,2,x 2 17',
  });
  return {
    settings,
    state: { ...initialState(settings), last: [{ x: 5, y: 1 }], result: { winner: 'W', reason: 'road' } },
  };
}

const list = (items: string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const openings: Record<Exclude<Settings['opening'], 'swap'>, string> = {
  none: 'no opening swap',
  double: 'a double black stack opening',
  danish: 'a Danish sandwich opening',
  noedge: 'a no-edge opening',
  pie: 'the pie rule',
};

/** Name the game in words, e.g. "6x6 Tak with a duck and fog of war". */
export function describeRules(s: Settings): string {
  const { W, B } = s.sides;
  const kungFu = s.order === 'kung-fu',
    turnless = kungFu || s.order === 'simultak';
  const twists: string[] = [];
  const add = (name: string, has: (side: Side) => boolean) => {
    if (has(W) || has(B)) twists.push(has(W) && has(B) ? name : `${name} for ${has(W) ? 'White' : 'Black'}`);
  };
  if (s.order === 'doubled') twists.push('doubled turns');
  if (s.order === 'thue-morse') twists.push('Thue-Morse turns');
  add('a wraparound board', side => side.torus);
  if (s.holes.length)
    twists.push(s.holes.length === 1 ? 'a hole in the board' : `${s.holes.length} holes in the board`);
  add('fog of war', side => side.fog !== 'off');
  add('a duck', side => side.duck);
  add('snak spreads', side => side.snak !== 'off');
  add('void spreads', side => side.void !== 'off');
  add('stack placement', side => side.placeOnOwnStacks !== 'off');
  add('crossroads', side => side.road === 'crossroads');
  add('no road wins', side => side.road === 'off');
  add('no walls', side => !side.walls);
  // Either opening is ordinary without turns.
  if (!turnless && s.opening !== 'swap') twists.push(openings[s.opening]);
  if (s.komi) twists.push(`${Math.abs(s.komi)} komi for ${s.komi > 0 ? 'Black' : 'White'}`);
  if (
    (
      ['stones', 'caps', 'carry', ...(kungFu ? (['placementMs', 'movementMs', 'travelMs'] as const) : [])] as const
    ).some(k => W[k] !== B[k])
  )
    twists.push('uneven sides');
  if (s.tps) twists.push('a custom starting position');
  const name = kungFu ? 'real-time Kung-fu Tak' : s.order === 'simultak' ? 'Simultak' : 'Tak';
  return `${s.size}x${s.size} ${name}${twists.length ? ` with ${list(twists)}` : ''}`;
}

function describeClock({ sides: { W, B } }: Settings): string {
  const clock = ({ base, increment }: Side) =>
    !base
      ? 'no clock'
      : `${base % 60 ? `${base} s` : `${base / 60} min`}${increment ? ` + ${increment} s per move` : ''}`;
  const white = clock(W),
    black = clock(B);
  return white === black ? `${white[0].toUpperCase()}${white.slice(1)}.` : `White has ${white}, Black has ${black}.`;
}

export function gameEmbed({ settings, status, players, result }: EmbedGame): Omit<Embed, 'image'> {
  const rules = describeRules(settings),
    clock = describeClock(settings);
  if (status === 'open') {
    const host = players.W ?? players.B ?? 'Someone';
    return {
      title: `${host} is looking for an opponent`,
      description: `Join as ${players.W ? 'Black' : 'White'} for a game of ${rules}. ${clock}`,
      imageAlt: 'The starting position',
    };
  }
  const title = `${players.W ?? 'White'} vs ${players.B ?? 'Black'}`;
  return status === 'live'
    ? { title, description: `Watch them play ${rules}. ${clock}`, imageAlt: 'The board when this was linked' }
    : {
        title,
        description: `${resultText(result, players)}. Replay their game of ${rules}.`,
        imageAlt: 'The final position',
      };
}

const escapeHtml = (value: string) => value.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
/** Fill the page's head. Embeds need absolute addresses, so the origin comes from the request. */
export function embedTags({ title, description, image, imageAlt }: Embed, origin: string, path: string): string {
  const meta = (attribute: string, name: string, content: string | number) =>
    `<meta ${attribute}="${name}" content="${escapeHtml(String(content))}">`;
  return [
    `<title>${escapeHtml(title === 'Variantak' ? title : `${title} - Variantak`)}</title>`,
    meta('name', 'description', description),
    meta('property', 'og:site_name', 'Variantak'),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', origin + encodeURI(path)),
    meta('property', 'og:image', origin + image),
    meta('property', 'og:image:type', 'image/png'),
    meta('property', 'og:image:width', imageSize.width),
    meta('property', 'og:image:height', imageSize.height),
    meta('property', 'og:image:alt', imageAlt),
    meta('name', 'twitter:card', 'summary_large_image'), // Also what makes Discord show the image at full width.
  ].join('\n  ');
}
