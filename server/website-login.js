import { createHash,randomBytes } from 'node:crypto';

const deny=()=>Object.assign(new Error('Login request is not authorized'),{code:'LOGIN_CONTEXT_INVALID'});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class WebsiteLoginService {
  constructor({sites=[],driver,now=Date.now,approvalMs=300000,executionMs=120000}={}) {
    this.sites=new Map(sites.map(site=>[site.id,Object.freeze({...site})]));this.driver=driver;this.now=now;
    this.approvalMs=approvalMs;this.executionMs=executionMs;this.jobs=new Map();this.profiles=new Set();
  }
  async run(context,params,elicit,signal) {
    if(typeof context?.principalId!=='string'||!context.principalId||typeof context?.callId!=='string'||!context.callId||typeof elicit!=='function'||!params||Object.keys(params).some(key=>key!=='siteId'))throw deny();
    const site=this.sites.get(params.siteId);if(!site)throw deny();
    const key=`${context.principalId}\0${context.callId}`,fingerprint=digest(site);
    for(const [oldKey,old]of this.jobs)if(old.settledAt!=null&&old.settledAt+600000<=this.now())this.jobs.delete(oldKey);
    const previous=this.jobs.get(key);
    if(previous){if(previous.fingerprint!==fingerprint)throw deny();return previous.promise;}
    // Expired terminal entries may be forgotten: a new invocation always asks
    // for a new native approval; old elicitation response ids cannot authorize it.
    if(this.jobs.size>=256)throw Object.assign(Error('Login ledger full'),{code:'LOGIN_BUSY'});
    const job={id:randomBytes(16).toString('hex'),fingerprint,promise:null};
    job.promise=this.perform(job,site,elicit,signal).finally(()=>{job.settledAt=this.now();});this.jobs.set(key,job);return job.promise;
  }
  async perform(job,site,elicit,signal) {
    let status='awaiting_approval',reason='',approvalTimer,executionTimer;
    const result=()=>({id:job.id,siteId:site.id,status,...(reason?{reason}:{})});
    const expires=this.now()+this.approvalMs;
    const expired=Symbol('expired');
    try {
      const response=await Promise.race([
        elicit({mode:'form',message:`Approve website login / re-authentication?\nSite: ${site.label} (${new URL(site.url).hostname})\nAccount: ${site.accountHint}\nIntent: reuse the selected host browser profile; manual MFA may be needed.\nApproval expires in 5 minutes. No passwords or codes are requested in this card.`,requestedSchema:{type:'object',properties:{approve:{type:'boolean',title:'Allow this one login attempt',default:false}},required:['approve']}}),
        new Promise(resolve=>{approvalTimer=setTimeout(()=>resolve(expired),this.approvalMs);approvalTimer.unref();})
      ]);
      clearTimeout(approvalTimer);
      if(response===expired||this.now()>=expires){status='expired';return result();}
      if(signal?.aborted||response?.action!=='accept'||response.content?.approve!==true){status='cancelled';return result();}
      const profile=site.profile||'default';
      if(this.profiles.has(profile)){status='failed';reason='BROWSER_PROFILE_BUSY';return result();}
      this.profiles.add(profile);status='running';
      const abort=new AbortController(),cancel=()=>abort.abort();signal?.addEventListener('abort',cancel,{once:true});
      if(signal?.aborted)abort.abort();
      let driverRun;
      try {
        driverRun=Promise.resolve().then(()=>this.driver.run(site,abort.signal));
        const release=()=>{signal?.removeEventListener('abort',cancel);this.profiles.delete(profile);};
        // A timeout may return an unknown result, but another attempt cannot
        // use the profile until this exact driver's owned child has stopped.
        driverRun.then(release,release);
        const outcome=await Promise.race([
          driverRun,
          new Promise(resolve=>{executionTimer=setTimeout(()=>{abort.abort();resolve({status:'unknown',reason:'LOGIN_TIMEOUT'});},this.executionMs);executionTimer.unref();})
        ]);
        // Only explicit driver evidence can mark success. Page load, a URL,
        // cookies, or arbitrary caller-supplied success strings are insufficient.
        if(abort.signal.aborted){status='unknown';reason='LOGIN_INTERRUPTED';}
        else if(outcome?.status==='succeeded'&&outcome.verified===true){status='succeeded';reason='AUTHENTICATED_VIEW_VERIFIED';}
        else if(outcome?.status==='needs_manual'){status='needs_manual';reason='MANUAL_AUTH_REQUIRED';}
        else {status='unknown';reason=abort.signal.aborted?'LOGIN_INTERRUPTED':'LOGIN_NOT_VERIFIED';}
      }catch{status='unknown';reason='LOGIN_INTERRUPTED';}
      finally{clearTimeout(executionTimer);if(!driverRun){signal?.removeEventListener('abort',cancel);this.profiles.delete(profile);}}
      return result();
    }catch{status=signal?.aborted?'cancelled':'failed';reason='APPROVAL_UNAVAILABLE';return result();}
    finally{clearTimeout(approvalTimer);}
  }
}
