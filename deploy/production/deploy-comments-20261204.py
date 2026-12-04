import pathlib,subprocess,json,sys,hashlib,tarfile,os,urllib.request
os.umask(0o077)
r=pathlib.Path('/opt/thermech/releases/comments-20261204');r.mkdir(parents=True,exist_ok=True)
def out(a):return subprocess.check_output(a,text=True)
def inspect(n):return json.loads(out(['docker','inspect',n]))[0]
names={k:'reestr-docs-marketplace-'+k+'-1' for k in ['backend','frontend']}
def target(p):return '/app/'+p if p.startswith('backend/') else '/usr/share/nginx/'+p.removeprefix('frontend/')
def up(before,images,label):
 overlay={'services':{k:{'image':images[k],'environment':dict(v.split('=',1) for v in b['Config']['Env']),'command':b['Config']['Cmd']} for k,b in before.items()}}
 f=r/(label+'.private.json');f.write_text(json.dumps(overlay));labels=before['backend']['Config']['Labels'];cmd=['docker','compose','--project-directory',labels['com.docker.compose.project.working_dir'],'-p',labels['com.docker.compose.project']]
 for file in labels['com.docker.compose.project.config_files'].split(','):cmd+=['-f',file]
 cmd+=['-f',str(f)]
 subprocess.run(cmd+['up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','120','backend','frontend'],check=True)
if sys.argv[1]=='prepare':
 assert not (r/'before.private.json').exists()
 before={k:inspect(n) for k,n in names.items()};(r/'before.private.json').write_text(json.dumps(before))
 with tarfile.open('/tmp/registry-comments-20261204.tgz') as t:t.extractall(r,filter='data')
 changes=json.loads((r/'changes.json').read_text())
 for c in changes:
  assert hashlib.sha256((r/c['path']).read_bytes()).hexdigest()==c['after']
  k=c['path'].split('/')[0];assert out(['docker','exec',names[k],'sha256sum',target(c['path'])]).split()[0]==c['before']
 images={}
 for k in names:
  base='registry-'+k+'-before-comments:20261204';subprocess.run(['docker','tag',before[k]['Image'],base],check=True)
  for p in (r/k).rglob('*'):p.chmod(0o755 if p.is_dir() else 0o644)
  (r/k).chmod(0o755)
  (r/(k+'.Dockerfile')).write_text('FROM '+base+'\n'+('COPY backend/ /app/backend/\n' if k=='backend' else 'COPY frontend/html/ /usr/share/nginx/html/\n'))
  tag='registry-'+k+'-comments:20261204';subprocess.run(['docker','build','--network','none','-f',k+'.Dockerfile','-t',tag,'.'],cwd=r,check=True);images[k]=inspect(tag)['Id']
 (r/'images.json').write_text(json.dumps(images))
 code="""import assert from 'node:assert/strict';import {createSavedViewSchema} from './dist/saved-views/saved-views.schemas.js';import {documentExportQuerySchema} from './dist/documents/documents.schemas.js';import {DocumentsExportService} from './dist/documents/documents-export.service.js';assert.equal(createSavedViewSchema.parse({name:'Test',filters:{},columns:['comment','field:test']}).columns[0],'comment');assert.equal(documentExportQuerySchema.parse({columns:'comment,field:test'}).columns[0],'comment');const s=new DocumentsExportService({});assert.deepEqual(s.exportColumns(false,[],['comment'],[]).at(-1),{header:'Комментарии',key:'comment',width:50});console.log('PASS saved view/export schemas and XLSX comment column');"""
 subprocess.run(['docker','run','--rm','--network','none','-w','/app/backend',images['backend'],'node','--input-type=module','-e',code],check=True)
 print(json.dumps({'prepared':True,'images':images}))
elif sys.argv[1]=='apply':
 before=json.loads((r/'before.private.json').read_text());images=json.loads((r/'images.json').read_text());others={n:inspect(n)['Id'] for n in out(['docker','ps','--format','{{.Names}}']).splitlines() if n not in names.values()}
 for k in before:
  now=inspect(names[k]);assert now['Image']==before[k]['Image'];assert now['Config']['Env']==before[k]['Config']['Env']
 try:
  up(before,images,'apply')
  health=json.load(urllib.request.urlopen('https://reestr.navrotsky.ru/api/v1/health/ready',timeout=30));assert health['status']=='ready'
  for k in names:
   now=inspect(names[k]);assert now['Image']==images[k];assert dict(v.split('=',1) for v in now['Config']['Env'])==dict(v.split('=',1) for v in before[k]['Config']['Env'])
  for c in json.loads((r/'changes.json').read_text()):assert out(['docker','exec',names[c['path'].split('/')[0]],'sha256sum',target(c['path'])]).split()[0]==c['after']
  for n,id in others.items():assert inspect(n)['Id']==id
  assert urllib.request.urlopen('https://reestr.navrotsky.ru/legacy/index.html',timeout=30).read()==(r/'frontend/html/legacy/index.html').read_bytes()
  report={'status':'deployed','configurationPreserved':True,'otherContainersPreserved':True,'hashesVerified':True,'health':health};(r/'result.json').write_text(json.dumps(report));print(json.dumps(report))
 except Exception:
  up(before,{k:b['Image'] for k,b in before.items()},'rollback');raise
elif sys.argv[1]=='rollback':
 before=json.loads((r/'before.private.json').read_text());up(before,{k:b['Image'] for k,b in before.items()},'rollback')
