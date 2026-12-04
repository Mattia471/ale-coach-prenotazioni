import { corsForRequest, isDisallowedBrowserOrigin, checkoutReturnOrigin } from '../_shared/trusted-origins.ts';
import Stripe from 'npm:stripe@22.0.0';
import { createClient } from 'npm:@supabase/supabase-js@2';

Deno.serve(async req=>{
 const cors=corsForRequest(req);
 const json=(data:unknown,status=200)=>new Response(JSON.stringify(data),{status,headers:{...cors,'Content-Type':'application/json'}});
 const appUrl=checkoutReturnOrigin(req)||'';

 if(req.method==='OPTIONS')return new Response('ok',{status:isDisallowedBrowserOrigin(req)?403:200,headers:cors});
 if(isDisallowedBrowserOrigin(req))return json({error:'Origine non autorizzata'},403);
 if(req.method!=='POST')return json({error:'Metodo non consentito'},405);
 try{
  const secret=Deno.env.get('STRIPE_SECRET_KEY');
  const paymentsEnabled=Deno.env.get('STRIPE_PAYMENTS_ENABLED')==='true';
  const stripeEnvironment=Deno.env.get('STRIPE_ENVIRONMENT')||'test';
  const testMode=stripeEnvironment==='test'&&Boolean(secret && /^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(secret));
  const liveMode=stripeEnvironment==='live'&&Deno.env.get('STRIPE_LIVE_APPROVED')==='true'&&Boolean(secret && /^(?:sk|rk)_live_[A-Za-z0-9]+$/.test(secret));
  if(!paymentsEnabled||(!testMode&&!liveMode))
   return json({error:'Pagamenti non attivi: attesa configurazione Stripe e collaudo.'},503);
  const url=Deno.env.get('SUPABASE_URL')!;
  const anon=Deno.env.get('SUPABASE_ANON_KEY')!;
  const service=Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const token=req.headers.get('Authorization')?.replace(/^Bearer\s+/i,'');
  if(!token)return json({error:'Effettua l’accesso'},401);
  const auth=createClient(url,anon,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:{user},error:authError}=await auth.auth.getUser(token);
  if(authError||!user)return json({error:'Sessione non valida'},401);
  const verifiedUser=user;
  const admin=createClient(url,service,{auth:{persistSession:false,autoRefreshToken:false}});
  const body=await req.json();
  const stripe=new Stripe(secret!);
  if(body.packageId){
   const packageId=String(body.packageId);
   if(!appUrl.startsWith('https://'))return json({error:'URL app non configurato'},503);
   const {data:order,error:orderError}=await admin.rpc('begin_package_checkout',{p_client_id:user.id,p_package_id:packageId});
   if(orderError||!order)return json({error:'Pacchetto non disponibile o checkout temporaneamente non disponibile'},409);
   if(order.stripe_session_id){
    const previous=await stripe.checkout.sessions.retrieve(order.stripe_session_id);
    if(previous.status==='open'&&previous.url)return json({url:previous.url});
    if(previous.payment_status==='paid')return json({error:'Pagamento già ricevuto, attendi la conferma del pacchetto'},409);
    if(previous.status!=='expired')return json({error:'Checkout precedente ancora in elaborazione'},409);
    const {error:expireError}=await admin.rpc('expire_package_checkout_order',{p_order_id:order.id});
    if(expireError)throw expireError;
    const retried=await admin.rpc('begin_package_checkout',{p_client_id:user.id,p_package_id:packageId});
    if(retried.error||!retried.data)return json({error:'Impossibile riavviare il checkout'},409);
    return await createPackageSession(retried.data);
   }
   return await createPackageSession(order);
  }
  async function createPackageSession(order:{id:string;package_id:string;amount_cents:number;expires_at:string;client_id:string}) {
   const {data:pack}=await admin.from('packages').select('name').eq('id',order.package_id).single();
   const session=await stripe.checkout.sessions.create({
    mode:'payment',payment_method_types:['card'],customer_email:verifiedUser.email,
    line_items:[{price_data:{currency:'eur',unit_amount:order.amount_cents,product_data:{name:`Ale Coach · ${pack?.name||'Pacchetto lezioni'}`}},quantity:1}],
    client_reference_id:order.id,
    metadata:{kind:'package',order_id:order.id,client_id:verifiedUser.id,package_id:order.package_id},
    success_url:`${appUrl}/?payment=success`,cancel_url:`${appUrl}/?payment=cancelled`,
    expires_at:Math.floor(Date.now()/1000)+31*60
   },{idempotencyKey:`ale-package-order-${order.id}`});
   const {data:saved,error:saveError}=await admin.from('package_checkout_orders')
    .update({stripe_session_id:session.id}).eq('id',order.id).eq('status','pending')
    .is('stripe_session_id',null).select('id').maybeSingle();
   if(saveError)throw saveError;
   if(!saved) {
    const {data:current}=await admin.from('package_checkout_orders').select('stripe_session_id').eq('id',order.id).single();
    if(current?.stripe_session_id!==session.id)throw new Error('Ordine modificato durante il checkout');
   }
   return json({url:session.url});
  }
  const bookingId=String(body.bookingId||'');
  if(!/^[a-f0-9-]{36}$/i.test(bookingId))return json({error:'Prenotazione non valida'},400);
  const {data:booking,error}=await admin.from('bookings').select(
   'id,client_id,service_id,status,payment_mode,payment_status,amount_cents,expires_at,stripe_checkout_session_id,stripe_payment_intent_id'
  ).eq('id',bookingId).single();
  if(error||!booking||booking.client_id!==user.id)return json({error:'Prenotazione non trovata'},404);
  if(booking.payment_mode!=='online'||booking.stripe_payment_intent_id||
    !Number.isInteger(booking.amount_cents)||booking.amount_cents<50)
   return json({error:'Autorizzazione non disponibile'},409);
  if(!appUrl.startsWith('https://'))return json({error:'URL pubblico dell’app non configurato'},503);

  // Richiesta storica online non ancora autorizzata: convertirla in checkout non
  // visibile al coach. Le nuove richieste partono direttamente da "authorizing".
  if(booking.status==='pending'&&booking.payment_status==='unpaid'&&!booking.stripe_checkout_session_id){
   if(!booking.expires_at||Date.parse(booking.expires_at)<=Date.now())
    return json({error:'Richiesta scaduta. Scegli nuovamente lo slot.'},409);
   const {data:converted,error:conversionError}=await admin.from('bookings')
    .update({status:'authorizing',expires_at:new Date(Date.now()+35*60000).toISOString()})
    .eq('id',booking.id).eq('status','pending').eq('payment_status','unpaid')
    .is('stripe_checkout_session_id',null).select('id').maybeSingle();
   if(conversionError||!converted)return json({error:'Richiesta modificata: aggiorna la pagina'},409);
   booking.status='authorizing';
   booking.expires_at=new Date(Date.now()+35*60000).toISOString();
  }
  if(booking.status!=='authorizing')
   return json({error:'La richiesta è già stata inoltrata, annullata oppure scaduta'},409);
  if(booking.stripe_checkout_session_id){
   const previous=await stripe.checkout.sessions.retrieve(booking.stripe_checkout_session_id);
   if(previous.status==='open'&&previous.url)return json({url:previous.url});
   if(previous.status==='complete')return json({error:'Autorizzazione ricevuta: verifica lo stato della richiesta fra pochi istanti'},409);
   return json({error:'Checkout scaduto. Annulla la richiesta e scegli nuovamente lo slot.'},409);
  }
  if(!booking.expires_at||Date.parse(booking.expires_at)<Date.now()+31*60000)
   return json({error:'Il periodo per aprire un nuovo checkout è scaduto. Annulla e scegli nuovamente lo slot.'},409);
  const {data:serviceData}=await admin.from('services').select('name').eq('id',booking.service_id).single();
  const session=await stripe.checkout.sessions.create({
   mode:'payment',payment_method_types:['card'],customer_email:user.email,
   line_items:[{price_data:{currency:'eur',unit_amount:booking.amount_cents,
    product_data:{name:`Ale Coach · ${serviceData?.name||'Allenamento'}`}},quantity:1}],
   payment_intent_data:{
    capture_method:'manual',
    metadata:{booking_id:booking.id,client_id:user.id,kind:'booking_authorization'}
   },
   metadata:{booking_id:booking.id,client_id:user.id,kind:'booking_authorization'},
   client_reference_id:booking.id,
   success_url:`${appUrl}/?payment=authorized&booking=${booking.id}`,
   cancel_url:`${appUrl}/?payment=cancelled&booking=${booking.id}`,
   expires_at:Math.floor(Date.now()/1000)+30*60
  },{idempotencyKey:`ale-booking-manual-auth-v2-${booking.id}`});
  const {data:saved,error:saveError}=await admin.from('bookings')
   .update({stripe_checkout_session_id:session.id}).eq('id',booking.id).eq('status','authorizing')
   .is('stripe_checkout_session_id',null).select('id').maybeSingle();
  if(saveError)throw saveError;
  if(!saved){
   const {data:current}=await admin.from('bookings').select('stripe_checkout_session_id').eq('id',booking.id).single();
   if(current?.stripe_checkout_session_id!==session.id)throw new Error('Checkout modificato durante la prenotazione');
  }
  return json({url:session.url});
 }catch(e){console.error('create-checkout',e);return json({error:'Checkout temporaneamente non disponibile'},500)}
});
