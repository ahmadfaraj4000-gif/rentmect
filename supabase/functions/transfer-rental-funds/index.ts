import {createClient} from 'npm:@supabase/supabase-js@2';
import Stripe from 'npm:stripe@19.2.0';
import {transfer} from './transfer.js';
const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'authorization, apikey, x-client-info, content-type','Access-Control-Allow-Methods':'POST, OPTIONS','Cache-Control':'no-store'};
const url=Deno.env.get('SUPABASE_URL')!;
const admin=createClient(url,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const stripe=new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!);
Deno.serve(async req=>{
  if(req.method==='OPTIONS')return new Response(null,{headers});
  const authorization=req.headers.get('Authorization')||'';
  if(req.method!=='POST'||!authorization.startsWith('Bearer '))return new Response(null,{status:401,headers});
  const client=createClient(url,Deno.env.get('SUPABASE_ANON_KEY')!,{global:{headers:{Authorization:authorization}}});
  const {data:{user},error}=await client.auth.getUser(authorization.slice(7));
  if(error||!user)return new Response(null,{status:401,headers});
  try{
    return Response.json(await transfer(await req.json(),user.id,client,admin,stripe),{headers});
  }catch(err){
    const message=err instanceof Error && /^(Stripe capture|Missing Stripe|Transfer not confirmed|Unable to access|Incomplete transfer|Refresh the original)/.test(err.message)
      ?err.message:'Could not verify transfer eligibility. Refresh the rental and try again.';
    return Response.json({error:message},{headers,status:409});
  }
});
