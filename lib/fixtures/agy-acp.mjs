import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const trace = process.argv.find(arg => arg.startsWith('--trace='))?.slice(8);
const sid = 'fixture-gemini-session';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = data => send({ method: 'session/update', params: { sessionId: sid, update: data } });
const chunk = (kind,text) => update({ sessionUpdate: kind, content:{ type:'text', text } });
let turn;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (trace) appendFileSync(trace, line + '\n');
  const reply = result => send({ id:msg.id, result });
  switch (msg.method) {
    case 'initialize': reply({ protocolVersion:1, agentCapabilities:{ loadSession:true, promptCapabilities:{ image:true, embeddedContext:true } } }); break;
    case 'session/new': reply({ sessionId:sid }); break;
    case 'session/load': chunk('user_message_chunk','이전 메시지'); chunk('agent_message_chunk','이전 답변'); reply({}); break;
    case 'session/prompt':
      turn = msg.id; chunk('agent_thought_chunk','요청을 확인했어.');
      chunk('agent_message_chunk','자료를 '); chunk('agent_message_chunk','확인할게.');
      update({ sessionUpdate:'plan', entries:[{ content:'문서 확인', status:'in_progress' }] });
      update({ sessionUpdate:'tool_call', toolCallId:`lookup-${turn}`, title:'cuelo-maker · maker_status', status:'in_progress' });
      send({ id:'permission', method:'session/request_permission', params:{ sessionId:sid, toolCall:{ toolCallId:`lookup-${turn}`, title:'작업 상태 확인' }, options:[{ kind:'allow_once',optionId:'yes',name:'한 번 허용' },{ kind:'reject_once',optionId:'no',name:'거절' }] } }); break;
    case 'session/cancel': send({ id:turn,result:{ stopReason:'cancelled' } }); break;
    default: if (msg.id === 'permission' && msg.result?.outcome?.outcome === 'selected') {
      const accepted = msg.result.outcome.optionId === 'yes';
      update({ sessionUpdate:'tool_call_update', toolCallId:`lookup-${turn}`, status:accepted ? 'completed' : 'failed' });
      chunk('agent_message_chunk', accepted ? '작업 상태를 확인했어.' : '도구 실행을 거절했어.');
      send({ id:turn,result:{ stopReason:'end_turn' } });
    }
  }
}
