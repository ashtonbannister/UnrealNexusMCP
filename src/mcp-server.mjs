import { Server, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { MASTER_URI, ENABLED_GUIDANCE_URI, CATALOG_URI, STATUS_URI } from './guidance.mjs';
import {discover,observe,validateStep,workflow} from './agent-tools.mjs';
import {NexusError} from './errors.mjs';
import {searchCommands,describeSource} from './command-search.mjs';
import {PROVIDER_GUIDANCE_URI} from './provider-surface.mjs';

export const PROVIDER_PROTOCOL_VERSIONS = SUPPORTED_PROTOCOL_VERSIONS.filter(version => version.startsWith('2025-'));

const jsonContent = value => ({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value});
const objectSchema = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const idSchema = {type:'string',minLength:1,maxLength:160};
const invalidParams = message => new ProtocolError(ProtocolErrorCode.InvalidParams, message);
const stepSchema = objectSchema({id:{...idSchema,maxLength:256},arguments:{type:'object'}});
const controlTools = [
  {name:'nexus.status',description:'Read enablement, loaded backends and execution state without starting a backend.',inputSchema:objectSchema({})},
  {name:'nexus.search',description:'Use mode live for ranked callable candidates and blockers (connects providers). Use offline for static inventory including inner actions.',inputSchema:{type:'object',properties:{mode:{enum:['live','offline']},query:{type:'string',maxLength:256},limit:{type:'integer',minimum:1,maximum:50},offset:{type:'integer',minimum:0,maximum:100000}},required:['query'],additionalProperties:false}},
  {name:'nexus.describe_source',description:'Describe one static upstream source record and any exact current route bindings without starting a backend.',inputSchema:objectSchema({provider:idSchema,surface:idSchema,sourceEntry:idSchema})},
  {name:'nexus.describe',description:'Get exact arguments for a search id. Canonical parameters are local. Namespaced ids fetch the live provider schema.',inputSchema:objectSchema({id:stepSchema.properties.id})},
  {name:'nexus.plan',description:'Preview one canonical {id,arguments} or validate an ordered steps array. No dispatch or backend startup.',
    inputSchema:{type:'object',properties:{...stepSchema.properties,steps:{type:'array',minItems:1,maxItems:12,items:stepSchema}},
      oneOf:[{required:['id','arguments']},{required:['steps']}],additionalProperties:false}},
  {name:'nexus.inspect',description:'Read fresh state with a canonical canInspect id and its arguments. Use the returned fields for verification.',inputSchema:stepSchema},
  {name:'nexus.verify',description:'Repeat a canonical inspection and compare one exact JSON field. Example path ["transform","location","0"]. Only this field is checked.',
    inputSchema:objectSchema({...stepSchema.properties,path:{type:'array',minItems:1,maxItems:16,items:{type:'string',minLength:1,maxLength:256}},expected:{}})},
].map(t => ({...t,annotations:{readOnlyHint:true,idempotentHint:true,destructiveHint:false,openWorldHint:['nexus.inspect','nexus.verify','nexus.describe','nexus.search'].includes(t.name)}}));
controlTools.push({name:'nexus.execute',description:'Dispatch ONE explicit canonical or namespaced id with its exact arguments. May mutate. Never retry an uncertain call.',
  inputSchema:stepSchema,annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true}});

function controlArgs(args, names) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).some(k => !names.includes(k)) || names.some(k => !Object.hasOwn(args,k))) {
    throw invalidParams('Invalid Nexus control arguments.');
  }
  if (names.includes('id') && (typeof args.id !== 'string' || !args.id || args.id.length > 256)) throw invalidParams('Invalid canonical ID.');
}

// Each protocol connection/request gets its own SDK Server. All share ONE runtime
// and editor queue; a new HTTP request must never reset an uncertain editor.
export function createNexusServer(runtime) {
  const {gateway, guidance} = runtime;
  const operations = gateway.list().map(op => gateway.catalog.get(op.id));
  const enabledGuidance = guidance.forOperations(operations);
  const providers = gateway.providerSurface;
  const full = providers.providers.length > 0;
  const compact = runtime.compactTools === true;
  const guide = 'Start with nexus.status. Search short keywords with nexus.search mode live, then nexus.describe by id. '
    + 'Preview canonical steps with nexus.plan. Use nexus.inspect for baseline state, nexus.execute for one authorized call, '
    + 'then nexus.verify for a fresh field comparison. Stop on partial or unknown outcomes. ';
  const server = new Server({name:'unreal-nexus',version:'0.3.0'}, {
    // These providers use synchronous 2025-era elicitation. Negotiate that
    // protocol so a user decision resumes the SAME call, never a replayed
    // mutation disguised as a modern multi-round-trip continuation.
    ...(full ? {supportedProtocolVersions:PROVIDER_PROTOCOL_VERSIONS} : {}),
    capabilities:full ? {tools:{listChanged:true},resources:{listChanged:true,subscribe:true},prompts:{listChanged:true},completions:{}}
      : {tools:{},resources:{},prompts:{}}, inputRequired:{legacyShim:false},
    instructions:guide + (full
      ? 'Nexus exposes the complete MCP toolsets of its configured providers through this one server. '
        + 'Use <provider>__<native-tool-name> as the id with original native arguments; the result is returned unchanged. '
        + 'The tools gateway of UE-MCP and the unreal gateway of EngineWire expose their full inner catalogues. '
        + 'Read ' + PROVIDER_GUIDANCE_URI + ' for the original provider instructions and name mapping. '
        + 'Provider prompts use the same prefix. Prefix native resource URIs with unreal-nexus-provider://<provider>/. '
        + 'Full tools/resources/prompts discovery connects the configured providers. Canonical tools are also available; '
        + ENABLED_GUIDANCE_URI + ' governs those optional canonical workflows, not the full provider interface. '
        + 'Respect provider permissions and task authority; never retry an uncertain mutation.'
      : 'Use only the enabled canonical tools. Read ' + ENABLED_GUIDANCE_URI
      + ' for the governing workflow; the complete master draft is at ' + MASTER_URI
      + '. Tool discovery and nexus.plan do not start backends. Never bypass a refusal or retry an uncertain mutation.\n\n'
      + guidance.sections.get(0)),
  });
  const requestOptions = context => ({signal:context.mcpReq.signal,
    meta:context.mcpReq._meta,
    clientContext:{capabilities:context.mcpReq.envelope?.clientCapabilities ?? server.getClientCapabilities() ?? {},
      send:(request, options) => context.mcpReq.send(request, options)},
    ...(context.mcpReq._meta?.progressToken === undefined ? {} : {
      onprogress:progress => { void context.mcpReq.notify({method:'notifications/progress', params:{
        ...progress, progressToken:context.mcpReq._meta.progressToken,
      }}).catch(()=>{}); },
    }),
  });
  if (full) {
    const unsubscribe = providers.onNotification(notification => {
      void server.notification(notification).catch(()=>{});
    });
    server.onclose = unsubscribe;
  }
  const manifest = [...controlTools,...gateway.toolDefinitions()];
  server.setRequestHandler('tools/list', async (request, context) => {
    if (request.params?.cursor) throw invalidParams('This bounded manifest has no further pages.');
    if (compact) return {tools:controlTools};
    return {tools:[...manifest,...await gateway.listProviderTools(requestOptions(context))]};
  });
  server.setRequestHandler('tools/call', async (request, context) => {
    const {name,arguments:args = {}} = request.params;
    let dispatchName=name;
    try {
      if (name === 'nexus.status') { controlArgs(args,[]); const status=runtime.status();
        return jsonContent({...status,compactTools:compact,recovery:status.queue.blocked
          ? {outcome:'unknown',retry:false,next:'Reconcile externally before restarting. Do not replay.'} : null}); }
      if (name === 'nexus.search') {
        const {mode=compact?'live':'offline',...query}=args;
        if (mode==='live') return jsonContent(await discover(gateway,query,requestOptions(context)));
        if (mode!=='offline') throw new NexusError('INVALID_ARGUMENTS','Choose live or offline.');
        return jsonContent(await searchCommands(gateway,query));
      }
      if (name === 'nexus.describe_source') { controlArgs(args,['provider','surface','sourceEntry']); return jsonContent(await describeSource(gateway,args)); }
      if (name === 'nexus.describe') {
        controlArgs(args,['id']);
        if (!gateway.isProviderTool(args.id)) return jsonContent(gateway.describe(args.id));
        const tool=(await gateway.listProviderTools(requestOptions(context))).find(t=>t.name===args.id);
        if (!tool) throw new NexusError('PROVIDER_TOOL_NOT_FOUND','Refresh nexus.search in live mode.');
        return jsonContent(tool);
      }
      if (name === 'nexus.plan' && Object.hasOwn(args,'steps')) return jsonContent(workflow(gateway,args));
      if (name === 'nexus.inspect' || name === 'nexus.verify')
        return await observe(gateway,args,requestOptions(context),name==='nexus.verify');
      if (name === 'nexus.plan') { controlArgs(args,['id','arguments']); return jsonContent(gateway.plan(args.id,args.arguments)); }
      if (name==='nexus.execute') {
        validateStep(args);
        dispatchName=args.id;
      }
      const input=name==='nexus.execute'?args.arguments:args;
      if (gateway.isProviderTool(dispatchName)) return await gateway.executeProviderTool(dispatchName,input,requestOptions(context));
      return await gateway.execute(dispatchName,input,requestOptions(context));
    } catch (error) {
      if (gateway.isProviderTool(dispatchName) && error instanceof ProtocolError) throw error;
      // Error details from arbitrary transports can contain URLs/headers. Core
      // errors carry bounded user-facing messages; unknown exceptions are redacted.
      const code = typeof error.code === 'string' ? error.code : 'NEXUS_CALL_FAILED';
      const message = error.name === 'NexusError' ? error.message : 'The call was refused or failed; inspect the host diagnostics.';
      const response = jsonContent({error:code,message,queue:gateway.status().queue});
      if (error.backendResult && Array.isArray(error.backendResult.content)) {
        // Preserve a received native receipt, including diagnostics/images, even
        // when it cannot establish completion. Never substitute raw exceptions.
        response.content.push(...error.backendResult.content);
        response.structuredContent.nativeReceipt = error.backendResult;
      }
      return {...response,isError:true};
    }
  });
  const resources = [
    {uri:MASTER_URI,name:'Master workflow guidance',mimeType:'text/markdown',description:'Complete source-reviewed master skill guidance draft.'},
    {uri:ENABLED_GUIDANCE_URI,name:'Enabled workflow guidance',mimeType:'text/markdown',description:'Governing rules plus workflows for enabled capabilities.'},
    {uri:CATALOG_URI,name:'Enabled canonical catalogue',mimeType:'application/json'},
    {uri:STATUS_URI,name:'Gateway status',mimeType:'application/json'},
    ...(full ? [{uri:PROVIDER_GUIDANCE_URI,name:'Provider instructions',mimeType:'text/markdown',
      description:'Original provider instructions and namespaced tool, prompt and resource routing.'}] : []),
  ];
  server.setRequestHandler('resources/list',async (request, context) => ({resources:[...resources,
    ...await providers.listResources(requestOptions(context))]}));
  server.setRequestHandler('resources/templates/list',async (request, context) =>
    ({resourceTemplates:await providers.listResourceTemplates(requestOptions(context))}));
  server.setRequestHandler('resources/read',async (request, context) => {
    const uri = request.params.uri;
    if (providers.parseResource(uri)) return providers.requestResource('resources/read',request.params,requestOptions(context));
    const resource = resources.find(r => r.uri === uri);
    if (!resource) throw new ResourceNotFoundError(uri, 'Unknown Nexus resource.');
    const text = uri === PROVIDER_GUIDANCE_URI ? await providers.guidance(requestOptions(context))
      : uri === MASTER_URI ? guidance.master : uri === ENABLED_GUIDANCE_URI ? enabledGuidance
      : JSON.stringify(uri === CATALOG_URI ? operations.map(op => gateway.describe(op.id)) : runtime.status(),null,2);
    return {contents:[{uri,mimeType:resource.mimeType,text}]};
  });
  server.setRequestHandler('prompts/list',async (request, context) => ({prompts:[{
    name:'nexus_workflow',description:'Use the master workflow for one enabled canonical operation.',
    arguments:[{name:'capability',description:'Enabled canonical operation ID.',required:true}],
  },...await providers.listPrompts(requestOptions(context))]}));
  server.setRequestHandler('prompts/get',async (request, context) => {
    if (providers.isPrompt(request.params.name)) return providers.getPrompt(request.params,requestOptions(context));
    if (request.params.name !== 'nexus_workflow') throw invalidParams('Unknown prompt.');
    const args = request.params.arguments ?? {};
    if (Object.keys(args).some(k => k !== 'capability') || typeof args.capability !== 'string') throw invalidParams('An enabled capability is required.');
    const op = gateway.describe(args.capability);
    return {description:'Reviewed workflow for ' + op.id,messages:[{role:'user',content:{type:'text',text:
      guidance.forOperations([op]) + '\n## Selected operation\n\n```json\n' + JSON.stringify(op,null,2) + '\n```\n'}}]};
  });
  if (full) {
    for (const method of ['resources/subscribe','resources/unsubscribe']) {
      server.setRequestHandler(method, (request, context) => providers.requestResource(method,request.params,requestOptions(context)));
    }
    server.setRequestHandler('completion/complete', (request, context) => providers.complete(request.params,requestOptions(context)));
  }
  return server;
}
