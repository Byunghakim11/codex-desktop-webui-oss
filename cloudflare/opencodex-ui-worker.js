// Optional fixed-destination transport. Cloudflare Access must protect this
// hostname, and the loopback UI relay independently verifies its signed JWT.
// Missing Access assertions fail closed; there is no public model API route.
export async function relayUiRequest(request,env,fetchImpl=fetch) {
  const blocked=(code,status=403)=>new Response(code,{status,headers:{'cache-control':'private, no-store','content-type':'text/plain','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});
  let incoming,target,publicOrigin,tunnelOrigin;
  try {incoming=new URL(request.url);publicOrigin=new URL(env.PUBLIC_ORIGIN);tunnelOrigin=new URL(env.TUNNEL_ORIGIN);}catch{return blocked('Relay is not configured',503);}
  if(publicOrigin.protocol!=='https:'||tunnelOrigin.protocol!=='https:'||publicOrigin.origin!==env.PUBLIC_ORIGIN||tunnelOrigin.origin!==env.TUNNEL_ORIGIN||publicOrigin.username||publicOrigin.password||tunnelOrigin.username||tunnelOrigin.password)return blocked('Relay is not configured',503);
  if(incoming.origin!==publicOrigin.origin||request.url.length>8192||request.headers.get('upgrade'))return blocked('Route denied');
  if(!request.headers.get('cf-access-jwt-assertion'))return blocked('Cloudflare Access required',401);
  target=new URL(tunnelOrigin);target.pathname=incoming.pathname;target.search=incoming.search;
  const forwarded=new Request(target,request);
  for(const name of ['authorization','cookie','cf-access-client-id','cf-access-client-secret'])forwarded.headers.delete(name);
  forwarded.headers.set('host',target.host);
  let response;try{response=await fetchImpl(forwarded,{redirect:'manual'});}catch{return blocked('UI origin unavailable',502);}
  if(response.status>=300&&response.status<400)return blocked('UI authentication requires refresh',401);
  const headers=new Headers(response.headers);headers.set('cache-control','private, no-store');headers.set('x-content-type-options','nosniff');headers.set('referrer-policy','no-referrer');headers.delete('set-cookie');
  return new Response(response.body,{status:response.status,headers});
}
export default {fetch(request,env){return relayUiRequest(request,env);}};
