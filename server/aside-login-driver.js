import { spawn } from 'node:child_process';
import { childEnvironment } from './child-environment.js';

// The native elicitation service must approve before invoking this driver.
// It reuses an EXISTING visible Aside tab/profile. A one-shot temporary tab is
// deliberately not represented as a durable screen for manual authentication.
export class AsideLoginDriver {
  constructor({executable='aside',spawnImpl=spawn}={}){this.executable=executable;this.spawn=spawnImpl;}
  async run(site,signal) {
    if(signal?.aborted)throw Object.assign(Error(),{name:'AbortError'});
    const config={url:site.url,successSelector:site.successSelector,loginButton:site.loginButton};
    const code=`const wbConfig=${JSON.stringify(config)};
const wbOrigin=new URL(wbConfig.url).origin;
const wbTabs=await listBrowserTabs();
const wbTab=wbTabs.find(tab=>{try{return new URL(tab.url).origin===wbOrigin;}catch{return false;}});
let wbResult={status:'needs_manual'};
if(wbTab){
 await attachBrowserTab(wbTab.targetId);
 if(typeof page.bringToFront==='function')await page.bringToFront();
 const wbBefore=await snapshot(page,{interactive:true});
 if(new URL(page.url()).origin===wbOrigin){
  if(wbConfig.successSelector&&await page.locator(wbConfig.successSelector).isVisible())wbResult={status:'succeeded',verified:true};
  else if(wbConfig.loginButton&&wbBefore.tree.includes(wbConfig.loginButton)){
   const wbButton=page.getByRole('button',{name:wbConfig.loginButton,exact:true});
   if(await wbButton.count()===1){await wbButton.click();await snapshot(page,{interactive:true});
    if(new URL(page.url()).origin===wbOrigin&&wbConfig.successSelector&&await page.locator(wbConfig.successSelector).isVisible())wbResult={status:'succeeded',verified:true};
   }
  }
 }
}
console.log('WORKBENCH_LOGIN_RESULT:'+JSON.stringify(wbResult));`;
    const args=['repl','--file','-','--json'];if(site.profile)args.push('--profile',site.profile);
    return new Promise((resolve,reject)=>{
      let output='',finished=false,escalation,overflow=false;
      const env=childEnvironment();
      const child=this.spawn(this.executable,args,{shell:false,windowsHide:true,env,stdio:['pipe','pipe','ignore']});
      const cancel=()=>{
        try{child.kill();}catch{/* Already stopped. */}
        escalation??=setTimeout(()=>{try{child.kill('SIGKILL');}catch{/* Already stopped. */}},1000);escalation.unref();
      };
      signal?.addEventListener('abort',cancel,{once:true});
      child.stdout.on('data',chunk=>{if(overflow)return;output+=chunk.toString();if(output.length>131072){overflow=true;output='';cancel();}});
      child.stdin.on('error',()=>cancel());child.stdout.on('error',()=>cancel());
      child.once('error',()=>{if(finished)return;finished=true;clearTimeout(escalation);signal?.removeEventListener('abort',cancel);reject(Error('Aside unavailable'));});
      child.once('close',code=>{
        if(finished)return;finished=true;clearTimeout(escalation);signal?.removeEventListener('abort',cancel);
        if(signal?.aborted||code!==0||overflow)return reject(Error('Aside operation interrupted'));
        try {
          const envelope=JSON.parse(output),text=envelope.run?.content?.filter(item=>item.type==='text').map(item=>item.text).join('\n')??'';
          const marker=text.match(/WORKBENCH_LOGIN_RESULT:(\{[^\n]*\})/);
          const result=marker?JSON.parse(marker[1]):null;
          if(result?.status==='succeeded'&&result.verified===true)resolve({status:'succeeded',verified:true});
          else resolve({status:'needs_manual'});
        }catch{reject(Error('Aside result unavailable'));}
      });
      child.stdin.end(code);
      if(signal?.aborted)cancel();
    });
  }
}
