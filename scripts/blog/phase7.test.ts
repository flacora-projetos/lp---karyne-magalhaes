import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {contentFingerprint,isProductionEligible,presentationFingerprint,readArticles} from './core.mjs';
import {buildSnapshotRelease} from './phase6-release.mjs';
import {assertContentOnlyPaths,assertNoPrivateFields,materializePublicationSnapshot,normalizedPublicationSnapshot} from './phase7-publish.mjs';
import integrationHandler from '../../api/blog-publish-integration.ts';
import {dispatchPublicationOperation,publicationUiState,selectPublicationPullRequest,validIntegrationSecret,vercelDeployment} from '../../lib/blogPublisher.ts';
import {assertPreparedBase,classifyExternalFailure,evaluateRemoteChecks,isConfirmedProgressResponse,validatePullRequestIdentity} from './phase7-workflow.mjs';

const ROOT=process.cwd();
function sha(value:string){return crypto.createHash('sha256').update(value).digest('hex');}
function response(){return {code:0,body:null as any,headers:{} as Record<string,string>,setHeader(k:string,v:string){this.headers[k]=v;},status(code:number){this.code=code;return this;},json(body:any){this.body=body;return this;}};}
function fixture(){
  const published=readArticles('content/blog/published');
  const original=published[0];
  const article={...original,version:original.version+1,title:`${original.title} — Fase 7`,dateModified:'2026-10-09T15:30:00.000Z',status:'approved'} as any;
  const contentHash=contentFingerprint(article);const presentationHash=presentationFingerprint(article);const releaseHash=sha(JSON.stringify({contentHash,presentationHash}));
  article.approval={version:article.version,editorial:true,clinical:true,contentHash,presentationHash,releaseHash};
  return {schemaVersion:1,kind:'karyne-blog-publication-snapshot',articleId:'123e4567-e89b-42d3-a456-426614174000',articleVersionId:'123e4567-e89b-42d3-a456-426614174001',content_sha256:contentHash,presentation_sha256:presentationHash,release_sha256:releaseHash,article};
}

test('endpoint de integração não aceita chamada anônima e não expõe auth administrativa',async()=>{
  const res=response();await integrationHandler({method:'POST',headers:{},body:{action:'claim'}} as any,res as any);
  assert.equal(res.code,401);assert.equal(res.body.error,'Integração não autenticada');assert.equal(res.headers['Cache-Control'],'private, no-store');assert.equal(res.headers['X-Robots-Tag'],'noindex, nofollow');
});

test('segredo da integração usa comparação exata e rejeita diferenças',()=>{
  assert.equal(validIntegrationSecret('Bearer abc123','abc123'),true);
  assert.equal(validIntegrationSecret('Bearer abc124','abc123'),false);
  assert.equal(validIntegrationSecret(undefined,'abc123'),false);
});

test('automação nasce sem dispatch quando a chave hospedada está desligada',async()=>{
  const before=process.env.BLOG_PUBLICATION_AUTOMATION_ENABLED;delete process.env.BLOG_PUBLICATION_AUTOMATION_ENABLED;
  try{assert.deepEqual(await dispatchPublicationOperation('123e4567-e89b-42d3-a456-426614174000'),{status:'disabled',reason:'automation_disabled'});}finally{if(before===undefined)delete process.env.BLOG_PUBLICATION_AUTOMATION_ENABLED;else process.env.BLOG_PUBLICATION_AUTOMATION_ENABLED=before;}
});

test('estados de UI distinguem fila, publicação, sucesso e atenção',()=>{
  assert.equal(publicationUiState(null,false,null),'Aguardando revisão');
  assert.equal(publicationUiState(null,true,'hold'),'Aprovado sem publicar');
  assert.equal(publicationUiState({status:'queued'},true,'auto'),'Aguardando publicação');
  assert.equal(publicationUiState({status:'preparing'},true,'auto'),'Preparando');
  assert.equal(publicationUiState({status:'publishing'},true,'auto'),'Publicando');
  assert.equal(publicationUiState({status:'published'},true,'auto'),'Publicado');
  assert.equal(publicationUiState({status:'uncertain'},true,'auto'),'Precisa de atenção');
});

test('snapshot da Fase 7 não admite campos privados',()=>{
  const snapshot=fixture();assert.doesNotThrow(()=>assertNoPrivateFields(snapshot));
  assert.throws(()=>assertNoPrivateFields({...snapshot,reviews:[{reviewer_name:'Pessoa'}]}),/Campo privado/);
  assert.equal(normalizedPublicationSnapshot(snapshot).kind,'karyne-blog-approved-snapshot');
});

test('publicação recupera a ordem aprovada quando o banco reordena as chaves do conteúdo', () => {
  const snapshot = fixture();
  const reorder = (value:any):any => Array.isArray(value) ? value.map(reorder)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().reverse().map(key => [key, reorder(value[key])]))
      : value;
  const fromDatabase = reorder(snapshot);
  assert.notEqual(contentFingerprint(fromDatabase.article), snapshot.content_sha256);
  const normalized = normalizedPublicationSnapshot(fromDatabase);
  assert.equal(contentFingerprint(normalized.article), snapshot.content_sha256);
  assert.doesNotThrow(() => buildSnapshotRelease(normalized, readArticles('content/blog/published')));
  fromDatabase.article.body[0].text = 'Texto diferente';
  assert.throws(() => buildSnapshotRelease(normalizedPublicationSnapshot(fromDatabase), readArticles('content/blog/published')), /Hash de conteúdo.*divergente/);
});

test('publicação do acervo mantém autorização da cliente separada da revisão clínica', () => {
  const snapshot = fixture();
  const article = snapshot.article;
  article.version = 1;
  article.sourceId = '1643';
  const contentHash = contentFingerprint(article);
  const presentationHash = presentationFingerprint(article);
  const releaseHash = sha(JSON.stringify({contentHash,presentationHash}));
  article.approval = {version:1, editorial:true, clinical:false, contentHash, presentationHash, releaseHash};
  assert.equal(isProductionEligible(article), false);

  article.approval.clinicalAuthorization = 'karyne-legacy-2026-11-05';
  const authorized = {...snapshot,content_sha256:contentHash,presentation_sha256:presentationHash,release_sha256:releaseHash};
  const {manifest} = buildSnapshotRelease(normalizedPublicationSnapshot(authorized), readArticles('content/blog/published'));
  assert.equal(manifest.releases[0].payload.approval.clinical, false);
  assert.equal(manifest.releases[0].payload.approval.clinicalAuthorization, 'karyne-legacy-2026-11-05');
  assert.equal(isProductionEligible({...article,title:'Texto alterado após a autorização'}), false);
  assert.equal(isProductionEligible({...article,version:2}), false);
  assert.equal(isProductionEligible({...article,sourceId:null}), false);
  assert.equal(isProductionEligible({...article,approval:{...article.approval,editorial:false}}), false);
});

test('materialização é determinística pelo slug e remove somente o legado do mesmo artigo',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'karyne-f7-'));const input=path.join(tmp,'published');fs.mkdirSync(input,{recursive:true});
  for(const name of fs.readdirSync(path.join(ROOT,'content/blog/published')))if(name.endsWith('.json'))fs.copyFileSync(path.join(ROOT,'content/blog/published',name),path.join(input,name));
  try{
    const snapshot=fixture();const result=materializePublicationSnapshot(snapshot,input);const expected=path.join(input,`${snapshot.article.slug}.json`);
    assert.equal(result.target,expected);assert.equal(fs.existsSync(expected),true);assert.ok(result.legacySource);assert.equal(fs.existsSync(result.legacySource!),false);
    const publicJson=fs.readFileSync(expected,'utf8');assert.doesNotMatch(publicJson,/reviewer_name|recorded_by_user_id|evidence_json|lease_token|snapshot_json/);
    assert.equal(JSON.parse(publicJson).slug,snapshot.article.slug);assert.equal(result.release.html_sha256.length,64);
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});

test('gate de diff aceita só o artigo determinístico e eventual remoção legada',()=>{
  const slug='artigo-seguro';
  assert.equal(assertContentOnlyPaths([`content/blog/published/${slug}.json`],slug),true);
  assert.equal(assertContentOnlyPaths([`content/blog/published/${slug}.json`,'content/blog/published/01-antigo.json'],slug,'content/blog/published/01-antigo.json'),true);
  assert.throws(()=>assertContentOnlyPaths([`content/blog/published/${slug}.json`,'src/App.tsx'],slug),/fora do allowlist/);
  assert.throws(()=>assertContentOnlyPaths(['content/blog/published/01-antigo.json'],slug,'content/blog/published/01-antigo.json'),/arquivo determinístico/);
});

test('schema Fase 7 mantém intenção por versão, operação durável, trava global e pausa independente',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261009165851_editorial_phase7_publication.sql','utf8');
  assert.match(sql,/editorial_publication_intents/);assert.match(sql,/article_version_id uuid primary key/);assert.match(sql,/intent in \('auto','hold'\)/);
  assert.match(sql,/editorial_publication_operations/);assert.match(sql,/unique\(article_version_id, release_sha256\)/);assert.match(sql,/active_operation_id/);
  assert.match(sql,/values \('publication', true,/);assert.match(sql,/automation_key in \('gsc','publication'\)/);assert.match(sql,/enable row level security/);assert.match(sql,/revoke all .*authenticated/s);
});

test('aprovação final cria operação no mesmo RPC e somente para hashes exatos',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261009165851_editorial_phase7_publication.sql','utf8');
  const review=sql.slice(sql.indexOf('editorial_phase7_record_review'),sql.indexOf('editorial_phase7_save_version'));
  assert.match(review,/content_sha256 is distinct from p_input->>'contentSha256'/);assert.match(review,/presentation_sha256 is distinct from p_input->>'presentationSha256'/);
  assert.match(review,/v_editorial='approved' and v_clinical='approved'/);assert.match(review,/editorial_phase7_create_operation/);assert.match(review,/v_intent.intent='auto'/);
});

test('editar ou pedir correção cancela só fila pré-crítica e bloqueia reserva crítica',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261009165851_editorial_phase7_publication.sql','utf8');
  assert.match(sql,/status in \('reserved','preparing','publishing','verifying','uncertain'\)/);assert.match(sql,/status in \('queued','dispatch_pending','dispatched'\)/);
  assert.match(sql,/superseded_by_new_version/);assert.match(sql,/review_changes_requested/);assert.match(sql,/publicacao ja entrou em etapa critica/);
});

test('lease expirado após reserva vira incerto e não autoriza repetição cega',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261009165851_editorial_phase7_publication.sql','utf8');
  assert.match(sql,/lease_expired_after_reservation/);assert.match(sql,/status='uncertain'/);assert.match(sql,/reconcile_required/);
  const retry=sql.slice(sql.indexOf('editorial_phase7_retry_publication'));
  assert.match(retry,/status not in \('failed','blocked'\)/);assert.doesNotMatch(retry,/status not in \('failed','blocked','uncertain'\)/);
  assert.match(sql,/attempts >= 3/);assert.match(sql,/attempts=attempts\+1/);
});

test('workflow recebe somente operation_id, usa concorrência global e código confiável pinado',()=>{
  const yml=fs.readFileSync('.github/workflows/blog-auto-publish.yml','utf8');
  assert.match(yml,/workflow_dispatch:/);assert.match(yml,/operation_id:/);assert.doesNotMatch(yml,/snapshot:/);assert.doesNotMatch(yml,/article_url:/);
  assert.match(yml,/group: blog-production-publication/);assert.match(yml,/cancel-in-progress: false/);assert.match(yml,/BLOG_PUBLICATION_WORKFLOW_ENABLED == 'true'/);
  assert.match(yml,/actions\/checkout@11bd71901bbe5b1630ceea73d27597364c9af683/);assert.match(yml,/ref: main/);assert.match(yml,/persist-credentials: false/);
});

test('workflow valida build, diff content-only, avanço da main e merge sem bypass administrativo',()=>{
  const yml=fs.readFileSync('.github/workflows/blog-auto-publish.yml','utf8');
  for(const cmd of ['npm run lint','npm run test:blog','npm run build','npm run verify:build','assertContentOnlyPaths','CURRENT_MAIN','BASE_SHA','gh pr merge'])assert.match(yml,new RegExp(cmd.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.doesNotMatch(yml,/gh pr merge[^\n]*--admin/);assert.match(yml,/git add -- "\$TARGET_FILE"/);assert.match(yml,/git add -u -- "\$LEGACY_SOURCE"/);
});

test('confirmação exige merge, projeto/target/alias Vercel, HTML, canonical e sitemap reais',()=>{
  const source=fs.readFileSync('lib/blogPublisher.ts','utf8');
  assert.match(source,/githubCommitSha===mergeSha/);assert.match(source,/readyState==='READY'/);assert.match(source,/target==='production'/);assert.match(source,/BLOG_PUBLICATION_PRODUCTION_ALIAS/);assert.match(source,/alias\.includes\(BLOG_PUBLICATION_PRODUCTION_ALIAS\)/);
  assert.match(source,/html_hash_mismatch/);assert.match(source,/canonical_mismatch/);assert.match(source,/sitemap_missing_url/);assert.match(source,/editorial_confirm_gsc_publication/);assert.match(source,/editorial_phase7_mark_published/);
});

test('implantação é confirmada pelos detalhes mesmo quando a listagem omite aliases',async()=>{
  const savedToken=process.env.BLOG_PUBLISH_VERCEL_TOKEN;const original=globalThis.fetch;
  process.env.BLOG_PUBLISH_VERCEL_TOKEN='fake-vercel-token';
  const mergeSha='a'.repeat(40);const id='dpl_test123';const urls:string[]=[];
  let detail:any={id,project:{id:'prj_x5aS2Lns4FevJzp6EgPGnYZE9h8B'},meta:{githubCommitSha:mergeSha},readyState:'READY',target:'production',alias:['tratamentodomauhalito.com.br']};
  let detailStatus=200;
  globalThis.fetch=(async(url:any)=>{const u=String(url);urls.push(u);return new Response(JSON.stringify(u.includes('/v6/deployments?')?{deployments:[{uid:id,meta:{githubCommitSha:mergeSha},readyState:'READY',target:'production'}]}:detail),{status:u.includes('/v13/')?detailStatus:200,headers:{'Content-Type':'application/json'}});}) as any;
  try{
    assert.equal((await vercelDeployment(mergeSha))?.id,id);assert.ok(urls.some(u=>u.includes(`/v13/deployments/${id}?`)));
    const valid={...detail};
    for(const invalid of [{project:{id:'outro-projeto'}},{alias:['outro-dominio.com']},{target:'preview'},{meta:{githubCommitSha:'b'.repeat(40)}},{id:'dpl_other'}]){detail={...valid,...invalid};assert.equal(await vercelDeployment(mergeSha),null);}
    detailStatus=403;await assert.rejects(()=>vercelDeployment(mergeSha),/vercel_deployment_403/);
  }finally{globalThis.fetch=original;if(savedToken===undefined)delete process.env.BLOG_PUBLISH_VERCEL_TOKEN;else process.env.BLOG_PUBLISH_VERCEL_TOKEN=savedToken;}
});

test('GSC e publicação têm chaves de ativação e controles separados; cron mantém recuperação hospedada',()=>{
  const cron=fs.readFileSync('api/blog-gsc-cron.ts','utf8');const source=fs.readFileSync('lib/blogPublisher.ts','utf8');
  assert.match(cron,/BLOG_GSC_AUTOMATION_ENABLED/);assert.match(cron,/BLOG_PUBLICATION_AUTOMATION_ENABLED/);assert.match(cron,/recoverPublicationQueue\(2\)/);
  assert.match(source,/automation_key','publication'/);assert.match(source,/\['queued','dispatch_pending','dispatched'\]/);assert.match(source,/operator_paused_before_effect/);assert.doesNotMatch(source,/Indexing API/i);
});

test('base preparada é a identidade do checkout e avanço de main exige nova preparação',()=>{
  const a='a'.repeat(40),b='b'.repeat(40);
  assert.equal(assertPreparedBase(a,a),a);
  assert.throws(()=>assertPreparedBase(a,b),/main_advanced_during_prepare/);
  assert.throws(()=>assertPreparedBase('main',a),/base_sha_unavailable/);
});

test('checks remotos distinguem descoberta, nenhum obrigatório, pendência, falha e consulta indisponível',()=>{
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[],rollup:[],mergeStateStatus:'CLEAN',elapsedMs:10000}),{state:'wait',code:'check_discovery_grace'});
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[],rollup:[],mergeStateStatus:'CLEAN',elapsedMs:70000}),{state:'pass',code:'no_required_checks'});
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[{bucket:'pending'}],mergeStateStatus:'BLOCKED',elapsedMs:70000}),{state:'wait',code:'required_checks_pending'});
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[{bucket:'fail'}],elapsedMs:1000}),{state:'block',code:'required_check_failed'});
  assert.deepEqual(evaluateRemoteChecks({queryAvailable:false,elapsedMs:600000}),{state:'block',code:'remote_checks_unavailable'});
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[{bucket:'pending'}],elapsedMs:600000}),{state:'block',code:'required_checks_timeout'});
});

test('status rollup cobre checks e status contexts, não apenas check-runs',()=>{
  const pendingContext={__typename:'StatusContext',state:'PENDING'};
  const failedContext={__typename:'StatusContext',state:'ERROR'};
  assert.equal(evaluateRemoteChecks({requiredChecks:[pendingContext],elapsedMs:70000}).state,'wait');
  assert.deepEqual(evaluateRemoteChecks({requiredChecks:[failedContext],elapsedMs:70000}),{state:'block',code:'required_check_failed'});
});

test('pré-merge exige HEAD, base, estado e diff exatos',()=>{
  const head='a'.repeat(40),base='b'.repeat(40);const target='content/blog/published/artigo.json';
  const pr={state:'OPEN',isDraft:false,headRefOid:head,baseRefOid:base,mergeable:'MERGEABLE',files:[{path:target}]};
  assert.equal(validatePullRequestIdentity(pr,{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target]}),true);
  assert.throws(()=>validatePullRequestIdentity({...pr,headRefOid:'c'.repeat(40)},{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target]}),/pr_head_changed/);
  assert.throws(()=>validatePullRequestIdentity({...pr,files:[{path:target},{path:'src/App.tsx'}]},{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target]}),/pr_diff_outside_allowlist/);
  const legacy='content/blog/published/01-artigo.json';
  assert.equal(validatePullRequestIdentity(pr,{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target],optionalPaths:[legacy]}),true,'renomeação aparece só com o caminho novo');
  assert.equal(validatePullRequestIdentity({...pr,files:[{path:target},{path:legacy}]},{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target],optionalPaths:[legacy]}),true);
  assert.throws(()=>validatePullRequestIdentity({...pr,files:[{path:legacy}]},{expectedHeadSha:head,expectedBaseSha:base,expectedPaths:[target],optionalPaths:[legacy]}),/pr_expected_file_missing/);
});

test('estado terminal só é aceito depois de resposta HTTP e payload válidos',()=>{
  const blocked={success:true,result:{status:'blocked'}};
  assert.equal(isConfirmedProgressResponse(true,blocked,'blocked'),true);
  assert.equal(isConfirmedProgressResponse(false,blocked,'blocked'),false);
  assert.equal(isConfirmedProgressResponse(true,{success:false,result:{status:'blocked'}},'blocked'),false);
  assert.equal(isConfirmedProgressResponse(true,{success:true,result:{status:'publishing'}},'blocked'),false);
});

test('falha após efeito externo nunca presume ausência de merge só porque faltou PR_NUMBER local',()=>{
  const head='a'.repeat(40);
  assert.deepEqual(classifyExternalFailure({externalEffectStarted:false}),{state:'safe-before-effect',code:'external_effect_not_started'});
  assert.deepEqual(classifyExternalFailure({externalEffectStarted:true,queryAvailable:false,expectedHeadSha:head}),{state:'uncertain',code:'github_reconciliation_unavailable'});
  assert.deepEqual(classifyExternalFailure({externalEffectStarted:true,queryAvailable:true,pr:null,expectedHeadSha:head}),{state:'uncertain',code:'pull_request_not_confirmed'});
  assert.deepEqual(classifyExternalFailure({externalEffectStarted:true,queryAvailable:true,pr:{state:'OPEN',headRefOid:head},expectedHeadSha:head}),{state:'safe-before-merge',code:'pull_request_confirmed_unmerged'});
  assert.deepEqual(classifyExternalFailure({externalEffectStarted:true,queryAvailable:true,pr:{state:'MERGED',headRefOid:head,mergedAt:'2026-10-09T16:00:00Z'},expectedHeadSha:head}),{state:'reconcile-merge',code:'merge_detected'});
});

test('reconciliação seleciona somente PR que conserva o HEAD persistido',()=>{
  const head='a'.repeat(40);const other='b'.repeat(40);
  const selected=selectPublicationPullRequest([{number:1,head:{sha:other}},{number:2,head:{sha:head}}],head);
  assert.equal(selected?.number,2);assert.equal(selectPublicationPullRequest([{number:1,head:{sha:other}}],head),null);
  const source=fs.readFileSync('lib/blogPublisher.ts','utf8');
  assert.match(source,/head:`\$\{owner\}:\$\{op\.github_branch\}`/);assert.match(source,/search\/issues/);assert.doesNotMatch(source,/if\(!op\.github_pr_number\)return \{status:op\.status,reason:'pr_not_recorded'\}/);
});

test('workflow liga as proteções comportamentais ao caminho real de merge e falha',()=>{
  const yml=fs.readFileSync('.github/workflows/blog-auto-publish.yml','utf8');
  assert.match(yml,/\['ls-files','--others','--exclude-standard','-z'\]/);
  assert.doesNotMatch(yml,/^ {12}NODE$/m);
  assert.match(yml,/Capture exact prepared base/);assert.match(yml,/main_advanced_during_prepare/);assert.match(yml,/statusCheckRollup/);assert.match(yml,/--required/);
  assert.match(yml,/--match-head-commit "\$HEAD_SHA"/);assert.match(yml,/EXTERNAL_EFFECT_STARTED=true/);assert.match(yml,/failure_terminal_state_unconfirmed/);
  assert.match(yml,/hosted_worker_result_uncertain/);assert.doesNotMatch(yml,/SAFE_FAILURE_FILE/);assert.doesNotMatch(yml,/gh pr close/);assert.doesNotMatch(yml,/--admin/);
  const jobEnv=yml.slice(yml.indexOf('    env:'),yml.indexOf('    steps:'));assert.doesNotMatch(jobEnv,/secrets\./);
});

test('confirmação editorial não depende do ciclo GSC e falha posterior do GSC não desfaz publicação',()=>{
  const source=fs.readFileSync('lib/blogPublisher.ts','utf8');
  assert.doesNotMatch(source,/runBlogGscCycle/);assert.match(source,/editorial_confirm_gsc_publication/);assert.match(source,/editorial_phase7_mark_published/);
  const cron=fs.readFileSync('api/blog-gsc-cron.ts','utf8');assert.match(cron,/runBlogGscCycle/);
});

test('três artigos históricos não são retroativamente enfileirados pela migration',()=>{
  const sql=fs.readFileSync('supabase/migrations/20261009165851_editorial_phase7_publication.sql','utf8');
  const beforeFunctions=sql.slice(0,sql.indexOf('create or replace function public.editorial_phase7_create_operation'));
  assert.doesNotMatch(beforeFunctions,/insert into public\.editorial_publication_operations/i);assert.match(beforeFunctions,/insert into public\.editorial_automation_control/);
});
