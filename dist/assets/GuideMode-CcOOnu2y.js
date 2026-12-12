import{r as o,j as e,d as v}from"./index-kwomlj8e.js";const u="atlas-guide-change";function x(t){return`malkia.guide.${t||"anon"}`}function c(t){try{return localStorage.getItem(x(t))!=="0"}catch{return!0}}function f(){const{user:t}=v(),n=t==null?void 0:t.id,[r,i]=o.useState(()=>c(n));o.useEffect(()=>{i(c(n));const a=()=>i(c(n));return window.addEventListener(u,a),()=>window.removeEventListener(u,a)},[n]);const s=o.useCallback(()=>{try{localStorage.setItem(x(n),c(n)?"0":"1")}catch{}window.dispatchEvent(new Event(u))},[n]);return[r,s]}const p="atlas.guide.toggleSeen",b=()=>{try{return localStorage.getItem(p)==="1"}catch{return!0}};function w(){const[t,n]=f(),[r,i]=o.useState(b),s=()=>{if(!r){try{localStorage.setItem(p,"1")}catch{}i(!0)}n()},a=!t;return e.jsxs("span",{style:{position:"relative",display:"inline-flex"},children:[e.jsxs("button",{type:"button",onClick:s,className:a?"guide-toggle-breathe":void 0,title:t?"Hide the explanatory tips on this page":"Show explanatory tips under each field",style:{display:"inline-flex",alignItems:"center",gap:7,background:t?"var(--accent-dim)":"var(--surface2)",border:`1px solid ${t?"var(--accent)":"var(--border)"}`,borderRadius:999,padding:"4px 10px",cursor:"pointer",fontSize:11,color:t?"var(--accent)":"var(--text3)",fontWeight:600},children:[a&&e.jsx("style",{children:`
        @keyframes guideBreathe {
          0%, 100% { box-shadow: 0 0 0 0 rgba(var(--accent-rgb),.45); }
          50% { box-shadow: 0 0 0 6px rgba(var(--accent-rgb),0); }
        }
        .guide-toggle-breathe { animation: guideBreathe 2.2s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .guide-toggle-breathe { animation: none; } }
      `}),e.jsx("span",{"aria-hidden":"true",style:{fontFamily:"Georgia, serif",fontSize:15,lineHeight:0,transform:"translateY(3px)"},children:"❝"}),"Guided tips ",t?"on":"off"]}),!r&&e.jsxs("span",{className:"guide-toggle-callout","aria-hidden":"true",children:[e.jsx("svg",{width:"9",height:"9",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round",strokeLinejoin:"round",style:{flexShrink:0},children:e.jsx("path",{d:"M12 19V5M5 12l7-7 7 7"})}),"Not sure where to start? These tips explain each field."]}),!r&&e.jsx("style",{children:`
      .guide-toggle-callout {
        position: absolute; top: calc(100% + 5px); right: 0; z-index: 30;
        display: inline-flex; align-items: center; gap: 5px;
        white-space: nowrap; pointer-events: none;
        font-size: 10px; font-weight: 600; color: var(--accent);
        background: var(--surface); border: 1px solid var(--accent);
        border-radius: 7px; padding: 3px 8px;
        box-shadow: 0 4px 14px rgba(0,0,0,.35);
        animation: guideCalloutBob 1.6s ease-in-out infinite;
      }
      @keyframes guideCalloutBob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(3px); } }
      @media (prefers-reduced-motion: reduce) { .guide-toggle-callout { animation: none; } }
      @media (max-width: 760px) { .guide-toggle-callout { white-space: normal; max-width: 200px; text-align: left; } }
    `})]})}function k({children:t}){const[n,r]=f(),[i,s]=o.useState(!1),[a,h]=o.useState(!1),g=o.useRef(null);if(o.useLayoutEffect(()=>{if(!n||i)return;const l=g.current;l&&h(l.scrollHeight>l.clientHeight+1)},[n,i,t]),!n)return null;const m=()=>{try{localStorage.setItem(p,"1")}catch{}r()},d=a||i;return e.jsxs("div",{className:"guide-tip",style:{display:"flex",gap:7,alignItems:"flex-start",fontSize:11,lineHeight:1.55,color:"var(--text3)",background:"var(--accent-dim)",borderLeft:"2px solid var(--accent)",borderRadius:"0 7px 7px 0",padding:"6px 10px",margin:"6px 0 2px"},children:[e.jsx("style",{children:`
        .guide-tip .guide-tip-off { opacity: 0; pointer-events: none; transition: opacity .15s ease; }
        .guide-tip:hover .guide-tip-off, .guide-tip:focus-within .guide-tip-off { opacity: 1; pointer-events: auto; }
        @media (prefers-reduced-motion: reduce) { .guide-tip .guide-tip-off { transition: none; } }
        .guide-tip .guide-tip-clamp {
          display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
          overflow: hidden;
        }
      `}),e.jsx("span",{style:{color:"var(--accent)",flexShrink:0,marginTop:1},"aria-hidden":"true",children:e.jsxs("svg",{width:"11",height:"11",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"1.8",strokeLinecap:"round",strokeLinejoin:"round",children:[e.jsx("circle",{cx:"12",cy:"12",r:"9"}),e.jsx("path",{d:"M15.5 8.5l-2 5-5 2 2-5z"})]})}),e.jsxs("span",{style:{flex:1,minWidth:0},children:[e.jsx("span",{ref:g,className:i?void 0:"guide-tip-clamp",onClick:d&&!i?()=>s(!0):void 0,style:d&&!i?{cursor:"pointer"}:void 0,title:d&&!i?"Show the full tip":void 0,children:t}),d&&e.jsxs("button",{type:"button","aria-expanded":i,onClick:()=>s(l=>!l),style:{display:"inline-flex",alignItems:"center",gap:3,background:"transparent",border:"none",padding:"2px 0 0",cursor:"pointer",fontSize:10,fontWeight:700,color:"var(--accent)"},children:[i?"Less":"More",e.jsx("svg",{width:"9",height:"9",viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:"2.4",strokeLinecap:"round",strokeLinejoin:"round",style:{transform:i?"rotate(180deg)":void 0},children:e.jsx("polyline",{points:"6 9 12 15 18 9"})})]})]}),e.jsx("button",{type:"button",className:"guide-tip-off",onClick:m,title:"Hide these explanatory tips on every page (the Guided tips switch in the header brings them back)",style:{flexShrink:0,alignSelf:"center",background:"transparent",border:"1px solid var(--accent)",borderRadius:999,padding:"1px 8px",cursor:"pointer",fontSize:10,fontWeight:600,color:"var(--accent)",whiteSpace:"nowrap"},children:"Turn tips off"})]})}export{w as G,k as a};
