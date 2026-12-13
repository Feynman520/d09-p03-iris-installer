// 실제 서비스에 연결하지 않는 테스트용 공식 프로그램 대역. 이 폴더 밖에는 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';

const [agent,...args]=process.argv.slice(2);
const folder=path.resolve(import.meta.dirname);
const home=path.join(folder,'_agent',agent);
if (process.env[agent==='claude'?'CLAUDE_CONFIG_DIR':'CODEX_HOME']!==home) process.exit(9);
if(['OPENAI_API_KEY','ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','TEAMCLAUDE_CONFIG','CODEX_ACCESS_TOKEN','OPENAI_BASE_URL'].some(k=>process.env[k]))process.exit(10);
const marker=path.join(folder,'simulated-'+agent);
const signed=()=>fs.existsSync(marker);
const email=[agent+'-fixture','example.invalid'].join('@');
const reply=out=>process.stdout.write(JSON.stringify(out)+'\n');
const login=()=>{fs.appendFileSync(marker,'1');};
if(agent==='claude'){
  if(args.join(' ')==='auth login --claudeai')login();
  else if(args.join(' ')==='auth status --json'){
    reply(signed()?{loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email}:{loggedIn:false});
    if(!signed())process.exitCode=1;
  }else process.exitCode=7;
}else if(agent==='codex'){
  if(args.splice(0,4).join(' ')!=='-c model_provider=openai -c forced_login_method=chatgpt')process.exit(8);
  if(args.join(' ')==='login')login();
  else if(args.join(' ')==='app-server --listen stdio://'){
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,params}=JSON.parse(line);
      if(method==='initialize')reply({id,result:{userAgent:'gate-check'}});
      else if(method==='account/read' && params.refreshToken===false)reply({id,result:{account:signed()?{type:'chatgpt',email}:null}});
      else if(method!=='initialized')process.exit(11);
    }
  }else process.exitCode=7;
}else process.exitCode=12;
