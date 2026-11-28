import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { resolve, sep } from 'node:path';

// Workers can run on other Bun threads. This process-local channel is never an
// on-disk grant, nor is any authority read from a task's environment or command.
export class ScopeAdmission {
  readonly address = `cuelo-scope:${randomUUID()}`;
  readonly #channel = new BroadcastChannel(this.address);
  readonly #assignments = new Map<string, {id:string; cwd:string; owned:string[]; lease?:string; draining?:()=>void}>();
  constructor() {
    this.#channel.unref();
    this.#channel.onmessage = ({data}) => {
      if (data?.op!=='acquire' && data?.op!=='release') return;
      try {
        const entry=this.#assignments.get(data.key);
        if (!entry) throw Error('Scope worker: unknown parent assignment');
        if (data.op==='release') {
          if(entry.lease===data.lease) {entry.lease=undefined;entry.draining?.();}
          this.#channel.postMessage({reply:data.request}); return;
        }
        if(entry.draining) throw Error(`Scope worker: ${entry.id} is changing grants`);
        if(entry.lease) throw Error(`Scope worker: ${entry.id} still has an active epoch`);
        for (const other of this.#assignments.values()) {
          if (!other.lease || entry===other) continue;
          for(const a of entry.owned) for(const b of other.owned){
            const x=resolve(entry.cwd,a).toLowerCase(), y=resolve(other.cwd,b).toLowerCase();
            if(x===y||x.startsWith(y+sep)||y.startsWith(x+sep)) throw Error(`Scope worker: ${entry.id} (${a}) overlaps active ${other.id} (${b})`);
          }
        }
        const lease=entry.lease=data.request;
        this.#channel.postMessage({reply:data.request,lease,owned:entry.owned});
      }catch(e){this.#channel.postMessage({reply:data.request,error:String(e)})}
    };
  }
  register(id:string,cwd:string,owned:string[]) {
    const key=randomUUID();this.#assignments.set(key,{id,cwd,owned:[...owned]});
    return {address:this.address,key};
  }
  async revise(id:string,owned:string[]) {
    const found=[...this.#assignments].find(([,e])=>e.id===id);
    if(!found)throw Error(`Scope worker: no parent grant for ${id}`);
    const [key,entry]=found;
    if(entry.draining)throw Error(`Scope worker: ${id} already draining`);
    if(entry.lease){
      let timer:ReturnType<typeof setTimeout>|undefined;
      try { await new Promise<void>((ok,fail)=>{
        entry.draining=ok;
        timer=setTimeout(()=>fail(Error(`Scope worker: ${id} has not acknowledged teardown; grant unchanged`)),5000);
        this.#channel.postMessage({op:'fence',key,lease:entry.lease});
      }); }finally{clearTimeout(timer);entry.draining=undefined;}
    }
    entry.owned=[...owned]; // Next acquisition validates against all then-active siblings.
  }
  close(){this.#channel.close();this.#assignments.clear()}
}
