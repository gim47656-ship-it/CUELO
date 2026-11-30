import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { resolve, sep } from 'node:path';

type ChildBinding = { sessionId: string; file: string };
type PersistGrant = (binding: ChildBinding, owned: string[]) => void;
type Entry = {id:string; cwd:string; owned:string[]; persist?:PersistGrant; binding?:ChildBinding; lease?:string; idle?:boolean; pending?:Set<string>; cancelled?:Set<string>; draining?:()=>void; fence?:Promise<void>};

// Workers can run on other Bun threads. This process-local channel is never an
// on-disk grant, nor is any authority read from a task's environment or command.
export class ScopeAdmission {
  readonly address = `cuelo-scope:${randomUUID()}`;
  readonly #channel = new BroadcastChannel(this.address);
  readonly #assignments = new Map<string, Entry>();
  readonly #children = new Map<string, string>();
  constructor() {
    this.#channel.unref();
    this.#channel.onmessage = ({data}) => {
      if (data?.op==='acquire') { void this.#acquire(data); return; }
      if (data?.op==='seal') {
        try {
          const entry=this.#assignments.get(data.key);
          const binding=data.binding as ChildBinding | undefined;
          if (!entry?.persist || !entry.lease || entry.binding || !binding?.sessionId || !binding.file
              || this.#children.has(binding.sessionId)) throw Error('Scope worker: invalid grant binding');
          entry.persist(binding,entry.owned);
          entry.binding=binding;
          this.#children.set(binding.sessionId,data.key);
          this.#reply(data.request,{});
        } catch (error) { this.#reply(data.request,{error:String(error)}); }
        return;
      }
      if (data?.op!=='release' && data?.op!=='idle' && data?.op!=='busy') return;
      const entry=this.#assignments.get(data.key);
      if (!entry) return this.#reply(data.request,{error:'Error: Scope worker: unknown parent assignment'});
      if (data.op==='release') {
        if (entry.lease===data.lease) { entry.lease=undefined; entry.idle=false; entry.draining?.(); }
        else if (entry.pending?.has(data.lease)) (entry.cancelled??=new Set()).add(data.lease); // A requester gave up before its grant.
      } else if (entry.lease!==data.lease) return this.#reply(data.request,{fenced:true});
      else if (data.op==='idle') entry.idle=true;
      else if (entry.draining) return this.#reply(data.request,{fenced:true});
      else entry.idle=false;
      this.#reply(data.request,{});
    };
  }
  #reply(request:string, body:object) { this.#channel.postMessage({reply:request,...body}); }
  #overlap(entry:Entry, other:Entry) {
    const under=(path:string, root:string)=>path===root||path.startsWith(root.endsWith(sep)?root:root+sep);
    for (const a of entry.owned) for (const b of other.owned) {
      const x=resolve(entry.cwd,a), y=resolve(other.cwd,b);
      if (under(x,y)||under(y,x)) return [a,b];
    }
  }
  // Disjoint requests never wait. Each check-and-grant runs without an await,
  // so two overlapping requests cannot both pass after a shared fence.
  async #acquire(data:{key:string;request:string}) {
    const entry=this.#assignments.get(data.key);
    (entry?.pending ?? (entry && (entry.pending=new Set())))?.add(data.request);
    try {
      if (!entry) throw Error('Scope worker: unknown parent assignment');
      if (entry.draining) throw Error(`Scope worker: ${entry.id} is changing grants`);
      // An idle sibling (between IRC turns) yields once; a busy one, or one that re-acquired after yielding, refuses.
      const yielded=new Set<Entry>();
      for (;;) {
        if (entry.lease) throw Error(`Scope worker: ${entry.id} still has an active epoch`);
        const idle:[string,Entry][]=[];
        for (const [key,other] of this.#assignments) {
          if (!other.lease || entry===other) continue;
          const hit=this.#overlap(entry,other);
          if (!hit) continue;
          if (!other.idle || yielded.has(other)) throw Error(`Scope worker: ${entry.id} (${hit[0]}) overlaps active ${other.id} (${hit[1]})`);
          idle.push([key,other]);
        }
        if (!idle.length) break;
        await Promise.all(idle.map(([key,other])=>{yielded.add(other);return this.#fence(key,other)}));
      }
      if (entry.cancelled?.delete(data.request)) return;
      const lease=entry.lease=data.request;
      this.#reply(data.request,{lease,owned:entry.owned});
    } catch(e) { entry?.cancelled?.delete(data.request); this.#reply(data.request,{error:String(e)}); }
    finally { entry?.pending?.delete(data.request); }
  }
  #fence(key:string, entry:Entry) {
    if (!entry.lease) return Promise.resolve();
    let timer:ReturnType<typeof setTimeout>|undefined;
    return entry.fence??=new Promise<void>((ok,fail)=>{
      entry.draining=ok;
      timer=setTimeout(()=>fail(Error(`Scope worker: ${entry.id} has not acknowledged teardown; grant unchanged`)),5000);
      this.#channel.postMessage({op:'fence',key,lease:entry.lease});
    }).finally(()=>{clearTimeout(timer);entry.draining=undefined;entry.fence=undefined});
  }
  register(id:string,cwd:string,owned:string[],persist?:PersistGrant,binding?:ChildBinding) {
    const existing=binding && this.#children.get(binding.sessionId);
    if(existing) {
      const entry=this.#assignments.get(existing)!;
      if(entry.id!==id || entry.cwd!==cwd || entry.binding?.file!==binding?.file)
        throw Error('Scope worker: conflicting child grant binding');
      return {address:this.address,key:existing};
    }
    const key=randomUUID();
    this.#assignments.set(key,{id,cwd,owned:[...owned],persist,binding});
    if(binding)this.#children.set(binding.sessionId,key);
    return {address:this.address,key};
  }
  async revise(id:string,owned:string[],childSessionId?:string) {
    const key=childSessionId && this.#children.get(childSessionId);
    const entry=key ? this.#assignments.get(key) : [...this.#assignments.values()].find(e=>e.id===id && !e.binding);
    if(!entry || entry.id!==id)throw Error(`Scope worker: no parent grant for ${id}`);
    if(entry.draining)throw Error(`Scope worker: ${id} already draining`);
    const entryKey=key || [...this.#assignments].find(([,e])=>e===entry)![0];
    await this.#fence(entryKey,entry);
    if(entry.binding)entry.persist?.(entry.binding,owned);
    entry.owned=[...owned]; // Next acquisition validates against all then-active siblings.
  }
  close(){this.#channel.close();this.#assignments.clear();this.#children.clear()}
}
