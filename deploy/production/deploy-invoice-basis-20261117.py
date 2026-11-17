import os,sys,json,pathlib,subprocess,tarfile,hashlib,secrets,time,urllib.request,urllib.error,urllib.parse
os.umask(0o077)
root=pathlib.Path('/opt/reestr-docs/releases/invoice-basis-20261117');root.mkdir(parents=True,exist_ok=True)
names={k:'reestr-docs-marketplace-'+k+'-1' for k in ['backend','frontend']}
expected={'backend':'sha256:111d601b0a46af5e6020d41de8a8d08befc540f87d6cc122207a2b1440ecc44f','frontend':'sha256:6cba14732c9f79e822113ced4664a5d7cac79215b8233451045fdc9223e010c8'}
def read(cmd):return subprocess.check_output(cmd,text=True)
def inspect(n):return json.loads(read(['docker','inspect',n]))[0]
def save(n,v):(root/n).write_text(json.dumps(v,indent=2))
def cmd(info,overlay):
 labels=info['Config']['Labels'];c=['docker','compose','--env-file',labels['com.docker.compose.project.environment_file'],'-p',labels['com.docker.compose.project']]
 for f in labels['com.docker.compose.project.config_files'].split(','):c+=['-f',f]
 return c+['-f',str(root/overlay)]
def up(before,kind):
 for k in ['backend','frontend']:subprocess.run(cmd(before[k],k+'.'+kind+'.private.json')+['up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120',k],check=True)
if len(sys.argv)>1 and sys.argv[1]=='rollback':
 up(json.loads((root/'before.private.json').read_text()),'rollback');print('Rolled back images; additive migration retained.');raise SystemExit()
assert not (root/'before.private.json').exists(),'Release already attempted'
before={k:inspect(n) for k,n in names.items()}
for k in names:assert before[k]['Image']==expected[k],'Concurrent release '+k
others={n:inspect(n)['Id'] for n in read(['docker','ps','--format','{{.Names}}']).splitlines() if n not in names.values()}
with tarfile.open('/tmp/invoice-basis-registry-overlay.tgz') as t:t.extractall(root,filter='data')
for directory in ['backend','frontend']:
 (root/directory).chmod(0o755)
 for entry in (root/directory).rglob('*'):entry.chmod(0o755 if entry.is_dir() else 0o644)
changes=json.loads((root/'changes.json').read_text())
for c in changes:
 assert hashlib.sha256((root/c['path']).read_bytes()).hexdigest()==c['after']
 if c['before']:
  p=c['path'];k=p.split('/')[0];target='/app/'+p if k=='backend' else '/usr/share/nginx/'+p.removeprefix('frontend/')
  assert hashlib.sha256(subprocess.check_output(['docker','exec',names[k],'cat',target])).hexdigest()==c['before'],p
images={}
for k in names:
 base='registry-basis-base-'+k+':20261117'
 subprocess.run(['docker','tag',expected[k],base],check=True)
 df='FROM '+base+'\n'+('COPY backend/ /app/backend/\n' if k=='backend' else 'COPY frontend/html/ /usr/share/nginx/html/\n')
 (root/(k+'.Dockerfile')).write_text(df)
 subprocess.run(['docker','build','--network','none','-f',k+'.Dockerfile','-t','reestr-docs-marketplace-'+k+':invoice-basis-20261117','.'],cwd=root,check=True)
 images[k]=inspect('reestr-docs-marketplace-'+k+':invoice-basis-20261117')['Id']
pg=inspect('reestr-docs-marketplace-postgres-1');pe=dict(v.split('=',1) for v in pg['Config']['Env']);pgname=pg['Name'].lstrip('/')
with (root/'database-before.dump').open('wb') as f:subprocess.run(['docker','exec',pgname,'pg_dump','-U',pe['POSTGRES_USER'],'-d',pe['POSTGRES_DB'],'-Fc'],stdout=f,check=True)
with (root/'database-before.dump').open('rb') as f:subprocess.run(['docker','exec','-i',pgname,'pg_restore','-l'],stdin=f,stdout=subprocess.DEVNULL,check=True)
network=next(iter(set(before['backend']['NetworkSettings']['Networks']) & set(pg['NetworkSettings']['Networks'])));env=dict(v.split('=',1) for v in before['backend']['Config']['Env'])
env['KP_BASIS_INTEGRATION_KEY']=env.get('KP_BASIS_INTEGRATION_KEY') or secrets.token_urlsafe(48)
assert all('\n' not in v for v in env.values())
def envfile(name,e):(root/name).write_text('\n'.join(k+'='+v for k,v in e.items()))
envfile('production.env.private',env)
# Verify migrations and routes against a restored isolated database, with CRM workers disabled.
testdb='invoice_basis_release_20261117';candidate='registry-basis-candidate-20261117'
subprocess.run(['docker','exec',pgname,'createdb','-U',pe['POSTGRES_USER'],testdb],check=True)
try:
 with (root/'database-before.dump').open('rb') as f:subprocess.run(['docker','exec','-i',pgname,'pg_restore','-U',pe['POSTGRES_USER'],'-d',testdb,'--no-owner'],stdin=f,check=True)
 ce=dict(env);url=urllib.parse.urlsplit(ce['DATABASE_URL']);ce['DATABASE_URL']=urllib.parse.urlunsplit(url._replace(path='/'+testdb));ce['KP_CONNECTOR_URL']='';ce['KP_CONNECTOR_PORTAL']=''
 envfile('candidate.env.private',ce)
 run=['docker','run','--rm','--network',network,'--env-file',str(root/'candidate.env.private'),images['backend']]
 subprocess.run(run+['node','dist/db/migrate.js'],check=True)
 subprocess.run(['docker','run','-d','--name',candidate,'--network',network,'--env-file',str(root/'candidate.env.private'),'-p','127.0.0.1:3823:3001',images['backend']],check=True,stdout=subprocess.DEVNULL)
 for _ in range(40):
  try:
   if json.load(urllib.request.urlopen('http://127.0.0.1:3823/api/v1/health/ready',timeout=2))['status']=='ready':break
  except Exception:pass
  time.sleep(1)
 else:raise RuntimeError('Candidate readiness failed')
 def request(path,body=None,key=None):
  req=urllib.request.Request('http://127.0.0.1:3823'+path,data=json.dumps(body).encode() if body is not None else None,method='PUT' if body is not None else 'GET',headers={'content-type':'application/json',**({'x-kp-integration-key':key} if key else {})})
  try:
   with urllib.request.urlopen(req,timeout=15) as r:return r.status,json.load(r)
  except urllib.error.HTTPError as e:return e.code,json.load(e)
 body={'portal':'thermech.bitrix24.ru','groupId':'release-test','revision':2,'documentId':None,'quoteId':None,'dealId':None,'invoiceIds':[]}
 assert request('/api/v1/integrations/kp/basis-links',body)[0]==401
 assert request('/api/v1/integrations/kp/basis-links',body,env['KP_BASIS_INTEGRATION_KEY'])[0]==200
 body['revision']=1;assert request('/api/v1/integrations/kp/basis-links',body,env['KP_BASIS_INTEGRATION_KEY'])[0]==200
 value=read(['docker','exec',pgname,'psql','-U',pe['POSTGRES_USER'],'-d',testdb,'-Atc',"select revision from registry_basis_groups where group_id='release-test'"]).strip();assert value=='2'
 assert request('/api/v1/registry/basis/search?search=17.11.2026')[0] in [401,403]
 print('Candidate passed: restored database, migration, authorization and stale-revision protection',flush=True)
finally:
 subprocess.run(['docker','rm','-f',candidate],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 subprocess.run(['docker','exec',pgname,'dropdb','-U',pe['POSTGRES_USER'],testdb],check=True)
# Add only the new migration; the installed production journal remains intact.
subprocess.run(['docker','run','--rm','--network',network,'--env-file',str(root/'production.env.private'),images['backend'],'node','dist/db/migrate.js'],check=True)
for k in names:
 oldenv=dict(v.split('=',1) for v in before[k]['Config']['Env'])
 apply={'image':images[k],'environment':env if k=='backend' else oldenv,'command':before[k]['Config']['Cmd']}
 rollback={'image':before[k]['Image'],'environment':oldenv,'command':before[k]['Config']['Cmd']}
 save(k+'.apply.private.json',{'services':{k:apply}});save(k+'.rollback.private.json',{'services':{k:rollback}})
 config=json.loads(read(cmd(before[k],k+'.apply.private.json')+['config','--format','json']))
 for key,value in apply['environment'].items():assert config['services'][k]['environment'][key]==value
save('before.private.json',before)
try:
 up(before,'apply')
 for n,cid in others.items():assert inspect(n)['Id']==cid,n
 for k in names:assert inspect(names[k])['Image']==images[k]
 health=json.load(urllib.request.urlopen('https://reestr.navrotsky.ru/api/v1/health/ready',timeout=20));assert health['status']=='ready'
 for c in changes:
  p=c['path'];k=p.split('/')[0];target='/app/'+p if k=='backend' else '/usr/share/nginx/'+p.removeprefix('frontend/')
  assert hashlib.sha256(subprocess.check_output(['docker','exec',names[k],'cat',target])).hexdigest()==c['after'],p
 html=urllib.request.urlopen('https://reestr.navrotsky.ru/legacy/index.html',timeout=20).read();assert hashlib.sha256(html).hexdigest()==next(c['after'] for c in changes if c['path']=='frontend/html/legacy/index.html')
 req=urllib.request.Request('https://reestr.navrotsky.ru/api/v1/integrations/kp/basis-links',data=b'{}',method='PUT',headers={'content-type':'application/json'})
 try:urllib.request.urlopen(req,timeout=20);raise AssertionError('Public route accepted missing key')
 except urllib.error.HTTPError as e:assert e.code==401
 result={'status':'deployed','sourceCommit':'0bebef5','images':images,'health':health,'migration':'0018_invoice_basis_links','existingMarketplaceFeaturesPreserved':True,'unrelatedContainersUnchanged':True,'integrationKeyConfigured':True,'candidateTests':['restored production database','migration','missing-key rejection','authenticated projection','stale revision ignored','user authorization required'],'rollback':'python3 '+str(root/'deploy-registry-basis.py')+' rollback'}
 save('result.json',result);print(json.dumps(result),flush=True)
except Exception:
 up(before,'rollback');raise
