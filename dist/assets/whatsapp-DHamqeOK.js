import{s as i}from"./index-kwomlj8e.js";const p={provider:"",api_key:"",api_url:"",sender_number:"",enabled:!1,template_receipt:`Habari *{{customer_name}}*! 🌸

Asante kwa ununuzi wako na Malkia Wellness.

🧾 *Receipt: {{ref}}*
📅 Tarehe: {{date}}
💳 Malipo: {{payment_method}}

{{items}}

💰 *Jumla: TZS {{total}}*

Maswali? WhatsApp sisi wakati wowote. Tunakupenda, Mama! 💕
_Malkia Wellness Group Ltd_`,template_invoice:`Habari *{{customer_name}}*,

Tuma invoice kutoka Malkia Wellness Group Ltd.

📄 *Invoice: {{ref}}*
📅 Tarehe: {{date}}
⏰ Due: {{due_date}}
💳 Terms: {{payment_terms}}

{{items}}

💰 *Invoice Total: TZS {{total}}*
{{outstanding_block}}

Lipa kupitia:
🏦 NMB Bank — *{{bank_account}}*
Ref: {{ref}}

Maswali? Wasiliana nasi. Asante! 🙏
_Malkia Wellness Group Ltd_`},f=async()=>{const{data:s}=await i.from("system_settings").select("value").eq("key","whatsapp_config").single();if(s!=null&&s.value)try{return{...p,...JSON.parse(s.value)}}catch{}return p},h=async s=>{await i.from("system_settings").upsert({key:"whatsapp_config",value:JSON.stringify(s)},{onConflict:"key"})},c=s=>{const e=s.replace(/[\s\-\(\)]/g,"");return e.startsWith("07")||e.startsWith("06")?"+255"+e.slice(1):e.startsWith("255")&&!e.startsWith("+")?"+"+e:e},m=async(s,e)=>{try{const[t,r]=s.api_key.split(":"),a=`https://api.twilio.com/2010-04-01/Accounts/${t}/Messages.json`,u=new URLSearchParams({From:`whatsapp:${s.sender_number}`,To:`whatsapp:${c(e.to)}`,Body:e.message}),n=await fetch(a,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Authorization:"Basic "+btoa(`${t}:${r}`)},body:u.toString()}),o=await n.json();return n.ok?{success:!0,message_id:o.sid,provider:"twilio"}:{success:!1,error:o.message||"Twilio error",provider:"twilio"}}catch(t){return{success:!1,error:t.message,provider:"twilio"}}},l=async(s,e)=>{var t,r,a,u;try{const n=await fetch(`${s.api_url}/whatsapp/1/message/text`,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`App ${s.api_key}`},body:JSON.stringify({from:s.sender_number,to:c(e.to),content:{text:e.message}})}),o=await n.json();return n.ok?{success:!0,message_id:(r=(t=o.messages)==null?void 0:t[0])==null?void 0:r.messageId,provider:"infobip"}:{success:!1,error:((u=(a=o.requestError)==null?void 0:a.serviceException)==null?void 0:u.text)||"Infobip error",provider:"infobip"}}catch(n){return{success:!1,error:n.message,provider:"infobip"}}},d=async(s,e)=>{try{const t=await fetch(s.api_url,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${s.api_key}`},body:JSON.stringify({to:c(e.to),message:e.message,type:e.type})}),r=await t.json();return{success:t.ok,message_id:r.id,error:t.ok?void 0:r.error,provider:"custom"}}catch(t){return{success:!1,error:t.message,provider:"custom"}}},w=async(s,e)=>{if(!s.enabled||!s.api_key||!s.provider)return{success:!1,error:"WhatsApp not configured. Set up in Settings → WhatsApp."};if(!e.to||e.to.length<8)return{success:!1,error:"Invalid phone number"};if(e.customer_id&&!e.is_transactional){const{data:r}=await i.from("customers").select("stage_paused").eq("id",e.customer_id).maybeSingle();if((r==null?void 0:r.stage_paused)===!0)return await i.from("whatsapp_sends").insert({customer_id:e.customer_id,customer_name:e.customer_name||null,phone:c(e.to),message_type:e.type,voucher_ref:e.ref,provider:s.provider,status:"blocked_paused",error:"Profile paused (sensitive exit) — automated send suppressed",sent_at:new Date().toISOString()}),{success:!1,error:"Customer profile is paused. Automated sends are suppressed for sensitive exits."}}let t;switch(s.provider){case"twilio":t=await m(s,e);break;case"infobip":t=await l(s,e);break;case"custom":t=await d(s,e);break;default:return{success:!1,error:"Unknown provider"}}return await i.from("whatsapp_sends").insert({customer_id:e.customer_id||null,customer_name:e.customer_name||null,phone:c(e.to),message_type:e.type,voucher_ref:e.ref,provider:s.provider,status:t.success?"sent":"failed",message_id:t.message_id||null,error:t.error||null,sent_at:new Date().toISOString()}).then(({error:r})=>{r&&console.warn("WA log error:",r.message)}),t},g=(s,e)=>{const t=e.items.map(a=>`  • ${a.name} x${a.qty} — TZS ${a.amount.toLocaleString()}`).join(`
`),r=e.outstanding>0?`
⚠️ *Previous Balance: TZS ${e.outstanding.toLocaleString()}*
💳 *Total Due: TZS ${(e.total+e.outstanding).toLocaleString()}*`:"";return s.replace("{{customer_name}}",e.customer_name).replace("{{ref}}",e.ref).replace("{{date}}",e.date).replace("{{due_date}}",e.due_date||"—").replace("{{payment_terms}}",e.payment_terms||"—").replace("{{items}}",t).replace("{{total}}",e.total.toLocaleString()).replace("{{outstanding_block}}",r).replace("{{bank_account}}",e.bank_account)};export{p as D,h as a,c as b,g as f,f as l,w as s};
