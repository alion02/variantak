import { applyAction, coord, defaultSettings, initialState, type Action, type Color, type Settings, type State } from './rules.js';

export type Entry = {action?:Action, state:State, actor?:Color, label?:string, visible?:string[]};
export function notation(action: Action | undefined, settings: Settings): string {
  if (!action) return 'Start';
  let ptn: string;
  switch (action.type) {
    case 'place': ptn = (action.kind === 'F' ? '' : action.kind) + coord(action.at); break;
    case 'pie': ptn = 'Swap colors'; break;
    case 'pass': ptn = 'Pass'; break;
    case 'spread': {
      const total = action.drops.reduce((n,d)=>n+d.count,0);
      let previous = action.from;
      const dirs = action.drops.map(d => {
        let x = d.at.x - previous.x, y = d.at.y - previous.y;
        if (settings.torus) {
          if (Math.abs(x) === settings.size - 1) x = -Math.sign(x);
          if (Math.abs(y) === settings.size - 1) y = -Math.sign(y);
        }
        previous = d.at;
        return x > 0 ? '>' : x < 0 ? '<' : y > 0 ? '+' : '-';
      });
      const straight = dirs.every(d=>d===dirs[0]);
      ptn = (total > 1 ? total : '') + coord(action.from) + (straight ? dirs[0] + (dirs.length > 1 ? action.drops.map(d=>d.count).join('') : '') : action.drops.map((d,i)=>`${dirs[i]}${d.count}`).join(''));
      break;
    }
  }
  return ptn + (action.duck ? ` / D${coord(action.duck)}` : '');
}

const position = (s: string) => ({x:s.charCodeAt(0)-97,y:Number(s[1])-1});
const place = (at:string, kind:'F'|'S'|'C'='F'):Action => ({type:'place',at:position(at),kind});
const spread = (from:string,at:string):Action => ({type:'spread',from:position(from),drops:[{at:position(at),count:1}]});
export const sandboxSettings = defaultSettings(5);
export function openingDemo(): Entry[] {
  const entries: Entry[] = [{state:initialState(sandboxSettings)}];
  const actions = [place('a1'),place('e5'),place('c3'),place('b2'),place('d3'),place('c2'),place('b3'),place('d2'),place('c4','S'),place('d4','C'),place('e3'),spread('c2','c3'),spread('b3','c3'),place('a4')];
  for (const action of actions) {
    const old = entries.at(-1)!.state;
    entries.push({action, actor: old.turn, state: applyAction(old,sandboxSettings,action)});
  }
  return entries;
}

export class Timeline {
  private lines: {id:number,head:string,entries:Entry[]}[] = [];
  private serial = 0;
  selected = 0;
  index = -1;
  main: Entry[];
  constructor(main: Entry[]) { this.main = main; }
  get entries() { return this.lines.find(v=>v.id===this.selected)?.entries ?? this.main; }
  get cursor() { return this.index < 0 ? this.entries.length - 1 : Math.min(this.index, this.entries.length-1); }
  get current() { return this.entries[this.cursor]; }
  get atLive() { return !this.selected && this.index < 0; }
  get branches() { return this.lines.map(({id,head})=>({id,head})); }
  move(index: number) { this.index = index >= this.entries.length - 1 ? -1 : Math.max(0,index); }
  choose(id: number) { this.selected = this.lines.some(l=>l.id===id) ? id : 0; this.index = -1; }
  append(entry: Entry, name: string, editMain = false) {
    const entries = this.entries;
    if (this.selected && this.cursor === entries.length - 1 || !this.selected && editMain && this.atLive) {
      entries.push(entry);
    } else {
      this.selected = ++this.serial;
      this.lines.push({id:this.selected,head:`${this.selected}. ${name}`,entries:[...entries.slice(0,this.cursor+1),entry]});
    }
    this.index = -1;
  }
}

export function resultText(result: State['result'], players?: Partial<Record<Color, string>>) {
  if (!result) return '';
  const name = result.winner && (players?.[result.winner] || (result.winner === 'W' ? 'White' : 'Black'));
  const reason = result.reason.toLowerCase().replaceAll('_','-');
  const label: Record<string,string> = {'road':'by road','crossroads':'by crossroads','flat':'on flats','flats':'on flats','flat count':'on flats','board fill':'on flats','fill':'on flats','flat out':'on flats','flat-out':'on flats','no-legal-actions':'on flats','timeout':'on time','time':'on time','resign':'by resignation','resignation':'by resignation'};
  const detail = label[reason] ?? `(${result.reason})`;
  return name ? `${name} wins ${detail}` : `Draw ${detail}`;
}
