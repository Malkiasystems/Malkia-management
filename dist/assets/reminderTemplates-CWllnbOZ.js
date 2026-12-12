const t=e=>"TZS "+Math.round(e).toLocaleString(),o=e=>new Date(e+"T00:00:00").toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"});function a(e){if(!e)return null;const n=e.replace(/\D/g,"");return n?n.startsWith("255")?n:n.startsWith("0")?"255"+n.slice(1):n:null}function r(e){const n=e.contactPerson||e.customerName;return e.overdue?`Hello ${n},

This is a payment follow-up from Malkia Wellness Group Ltd.

Invoice ${e.invoiceRef} of ${t(e.amount)} was due on ${o(e.dueDateIso)} and remains unsettled. Your account balance stands at ${t(e.balance)}.

Kindly arrange payment today, or reply with your payment plan so we keep your account in good standing.

Payment: M-Pesa / bank as per your invoice. Please use the invoice number as reference.

Asante,
Accounts — Malkia Wellness Group Ltd`:`Hello ${n},

A friendly reminder from Malkia Wellness Group Ltd.

Invoice ${e.invoiceRef} of ${t(e.amount)} falls due on ${o(e.dueDateIso)}. Kindly plan the payment so your account stays in good standing.

Payment: M-Pesa / bank as per your invoice. Please use the invoice number as reference.

Asante kwa ushirikiano,
Accounts — Malkia Wellness Group Ltd`}export{o as a,r as b,t as f,a as w};
