import {isDeepStrictEqual} from 'node:util';
import {NexusError} from './errors.mjs';
import {payloadOf} from './results.mjs';

const invalid = message => { throw new NexusError('INVALID_ARGUMENTS',message); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const words = value => value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? [];

export function validateStep(step,verify=false) {
  const keys = verify ? ['id','arguments','path','expected'] : ['id','arguments'];
  if (!record(step) || Object.keys(step).length !== keys.length || !keys.every(k=>Object.hasOwn(step,k))
    || typeof step.id !== 'string' || !step.id || step.id.length > 256 || !record(step.arguments))
    invalid('Supply exactly '+keys.join(', ')+'. Get id and argument schema from nexus.describe.');
  if (verify && (!Array.isArray(step.path) || !step.path.length || step.path.length > 16
    || step.path.some(k=>typeof k !== 'string' || !k || k.length > 256)))
    invalid('Use 1-16 JSON field names or array indices as strings in path.');
}

function barrier(status,id,read) {
  if (status.queue.blocked) return 'Unknown outcome. Reconcile externally before restarting. Never replay.';
  const hold = status.heldCapabilities.find(entry=>entry.id===id);
  if (hold) return hold.reason;
  if (!read && !status.allowWrites) return 'Writes disabled by host';
  if (status.editorIdentity==='unconfigured') return 'Editor target unconfigured';
  return null;
}

export async function discover(gateway,args,options) {
  const {query,limit=10,offset=0}=args;
  if (Object.keys(args).some(k=>!['query','limit','offset'].includes(k)) ||
    typeof query !== 'string' || query.length>256 || !Number.isInteger(limit) || limit<1 || limit>50 ||
    !Number.isInteger(offset) || offset<0 || offset>100000) invalid('Use query, optional limit 1-50 and offset 0-100000.');
  const tools=await gateway.listProviderTools(options);
  const status=gateway.status();
  const terms=[...new Set(words(query))];
  const rows=[];
  function add(kind,id,description,provider,effect,canInspect) {
    const name=words(id);
    const text=words(description+' '+provider);
    const matches=terms.map(term=>name.includes(term)?3:text.includes(term)?1:0);
    if (terms.length && !matches.some(Boolean)) return;
    const blocked=barrier(status,id,effect==='read'||effect==='read-hint');
    rows.push({id,kind,provider,effect,canInspect,blocked,description:description.slice(0,240),
      matched:matches.filter(Boolean).length,score:matches.reduce((a,b)=>a+b,0)});
  }
  const reads=new Set(gateway.toolDefinitions().filter(t=>t.annotations.readOnlyHint).map(t=>t.name));
  for (const op of gateway.list()) add('canonical',op.id,op.description,op.provider,op.effect,reads.has(op.id));
  for (const t of tools) add('provider',t.name,t.description??'',t.name.split('__')[0],
    t.annotations?.readOnlyHint===true?'read-hint':'may-write',false);
  rows.sort((a,b)=>Number(b.id===query)-Number(a.id===query) || b.matched-a.matched ||
    Number(!!a.blocked)-Number(!!b.blocked) || b.score-a.score || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return {results:rows.slice(offset,offset+limit),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null,
    terms, next:rows.length?'Describe the best scope match by id. Partial keyword matches are possible.':
      'Try fewer words or mode offline for inner gateway actions.',
    evidence:'Enabled canonical routes and advertised provider tools. Dispatch and editor state remain unchecked.'};
}

// Bind suggested reads only where the canonical contracts share an exact target.
function readback(gateway,step) {
  const route=new Map([
    ['actor.transform.editor',['actor.inspect.editor','actorPath']],
    ['actor.tag.add.editor',['actor.tags.list.editor','actorPath']],
    ['pcg.graph.connect.persisted',['pcg.graph.inspect','assetPath']],
  ]).get(step.id);
  if (!route || !gateway.list().some(op=>op.id===route[0])) return null;
  const [id,key]=route;
  const args={[key]:step.arguments[key]};
  gateway.plan(id,args);
  return {id,arguments:args};
}

export function workflow(gateway,args) {
  if (Object.keys(args).length!==1 || !Array.isArray(args.steps) || !args.steps.length || args.steps.length>12)
    invalid('Provide 1-12 canonical steps without other fields.');
  const status=gateway.status();
  const steps=args.steps.map((step,index)=>{
    validateStep(step);
    const plan=gateway.plan(step.id,step.arguments);
    return {suggestedInspection:readback(gateway,step),step:index+1,id:plan.id,provider:plan.provider,effect:plan.effect,postconditions:plan.postconditions,
      blocked:barrier(status,plan.id,plan.effect==='read'),
      next:plan.effect==='read'?'Check scope and result before continuing.':'Inspect the affected target independently before continuing.'};
  });
  return {dispatched:false,steps,blocked:steps.some(s=>s.blocked!==null),
    next:'Schemas checked only. Execute one authorized step at a time. Stop on failure, partial or uncertain outcome.'};
}

export async function observe(gateway,args,options,verify) {
  validateStep(args,verify);
  if (!gateway.toolDefinitions().some(t=>t.name===args.id && t.annotations.readOnlyHint))
    throw new NexusError('READ_REQUIRED','Choose an enabled canonical read with canInspect=true.');
  const result=await gateway.execute(args.id,args.arguments,options);
  if (!verify || result.isError || result._meta?.['unreal-nexus/result-policy']?.classification!=='response-received') return result;
  const readback=payloadOf(result);
  let actual=readback;
  let found=true;
  for (const key of args.path) {
    if ((!record(actual) && !Array.isArray(actual)) || !Object.hasOwn(actual,key)
      || (Array.isArray(actual) && !/^(0|[1-9][0-9]*)$/.test(key))) { found=false; break; }
    actual=actual[key];
  }
  const matched=found && isDeepStrictEqual(actual,args.expected);
  const check={matched,path:args.path,reason:!found?'missing or ambiguous readback':matched?'field equal':'field differs'};
  return {...result,isError:!matched,structuredContent:{check,readback},
    content:[{type:'text',text:JSON.stringify(check)},...result.content]};
}
