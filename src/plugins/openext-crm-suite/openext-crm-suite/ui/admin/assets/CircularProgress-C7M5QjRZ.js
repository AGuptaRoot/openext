import{g as R,b as j,r as z,f as F,_ as I,h as s,j as u,i as B,aQ as n,k as Q,s as p,b1 as y,b2 as w}from"./mount-DVMpcFxr.js";function W(r){return R("MuiCircularProgress",r)}j("MuiCircularProgress",["root","determinate","indeterminate","colorPrimary","colorSecondary","svg","circle","circleDeterminate","circleIndeterminate","circleDisableShrink"]);const _=["className","color","disableShrink","size","style","thickness","value","variant"];let l=r=>r,$,C,D,M;const t=44,A=w($||($=l`
  0% {
    transform: rotate(0deg);
  }

  100% {
    transform: rotate(360deg);
  }
`)),E=w(C||(C=l`
  0% {
    stroke-dasharray: 1px, 200px;
    stroke-dashoffset: 0;
  }

  50% {
    stroke-dasharray: 100px, 200px;
    stroke-dashoffset: -15px;
  }

  100% {
    stroke-dasharray: 100px, 200px;
    stroke-dashoffset: -125px;
  }
`)),G=r=>{const{classes:e,variant:a,color:c,disableShrink:d}=r,h={root:["root",a,`color${n(c)}`],svg:["svg"],circle:["circle",`circle${n(a)}`,d&&"circleDisableShrink"]};return Q(h,W,e)},K=p("span",{name:"MuiCircularProgress",slot:"Root",overridesResolver:(r,e)=>{const{ownerState:a}=r;return[e.root,e[a.variant],e[`color${n(a.color)}`]]}})(({ownerState:r,theme:e})=>s({display:"inline-block"},r.variant==="determinate"&&{transition:e.transitions.create("transform")},r.color!=="inherit"&&{color:(e.vars||e).palette[r.color].main}),({ownerState:r})=>r.variant==="indeterminate"&&y(D||(D=l`
      animation: ${0} 1.4s linear infinite;
    `),A)),L=p("svg",{name:"MuiCircularProgress",slot:"Svg",overridesResolver:(r,e)=>e.svg})({display:"block"}),U=p("circle",{name:"MuiCircularProgress",slot:"Circle",overridesResolver:(r,e)=>{const{ownerState:a}=r;return[e.circle,e[`circle${n(a.variant)}`],a.disableShrink&&e.circleDisableShrink]}})(({ownerState:r,theme:e})=>s({stroke:"currentColor"},r.variant==="determinate"&&{transition:e.transitions.create("stroke-dashoffset")},r.variant==="indeterminate"&&{strokeDasharray:"80px, 200px",strokeDashoffset:0}),({ownerState:r})=>r.variant==="indeterminate"&&!r.disableShrink&&y(M||(M=l`
      animation: ${0} 1.4s ease-in-out infinite;
    `),E)),V=z.forwardRef(function(r,e){const a=F({props:r,name:"MuiCircularProgress"}),{className:c,color:d="primary",disableShrink:h=!1,size:m=40,style:P,thickness:i=3.6,value:v=0,variant:S="indeterminate"}=a,N=I(a,_),o=s({},a,{color:d,disableShrink:h,size:m,thickness:i,value:v,variant:S}),k=G(o),f={},g={},x={};if(S==="determinate"){const b=2*Math.PI*((t-i)/2);f.strokeDasharray=b.toFixed(3),x["aria-valuenow"]=Math.round(v),f.strokeDashoffset=`${((100-v)/100*b).toFixed(3)}px`,g.transform="rotate(-90deg)"}return u.jsx(K,s({className:B(k.root,c),style:s({width:m,height:m},g,P),ownerState:o,ref:e,role:"progressbar"},x,N,{children:u.jsx(L,{className:k.svg,ownerState:o,viewBox:`${t/2} ${t/2} ${t} ${t}`,children:u.jsx(U,{className:k.circle,style:f,ownerState:o,cx:t,cy:t,r:(t-i)/2,fill:"none",strokeWidth:i})})}))});export{V as C};
