// Prepare a reviewed candidate for the existing frozen MMC origin. This pure
// function never writes/restarts a service. Apply only after operator approval
// and an unchanged-source hash check.
export function patchMmcOriginSource(source,parentOrigin) {
  let parent;try{parent=new URL(parentOrigin);}catch{throw Error('Invalid parent origin');}
  if(parent.protocol!=='https:'||parent.origin!==parentOrigin||parent.username||parent.password||parent.hostname.includes('*'))throw Error('Invalid parent origin');
  const csp=/'content-security-policy':\s*"frame-ancestors 'self'"/g;
  const frame=/,\s*'x-frame-options':\s*'SAMEORIGIN'/g;
  if(typeof source!=='string'||[...source.matchAll(csp)].length!==1||[...source.matchAll(frame)].length!==1)throw Error('MMC origin source changed; review required');
  return source.replace(csp,`'content-security-policy': "frame-ancestors 'self' ${parentOrigin}"`).replace(frame,'');
}
