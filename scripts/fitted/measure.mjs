// Offline only: same radix-2 FFT as pitch-check.mjs.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr0 = Math.cos(ang);
    const wi0 = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let j = 0; j < len / 2; j++) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
        const vI = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + len / 2] = uR - vR;
        im[i + j + len / 2] = uI - vI;
        const nwr = wr * wr0 - wi * wi0;
        wi = wr * wi0 + wi * wr0;
        wr = nwr;
      }
    }
  }
}


export const sr=44100, freq=m=>440*2**((m-69)/12);
export function spectrum(x,center,width,n=16384){
 const re=new Float64Array(n),im=new Float64Array(n),len=Math.min(n,Math.round(width*sr)),first=Math.round(center*sr-len/2);
 let power=0;
 for(let i=0;i<len;i++){const v=x[first+i]||0;re[i]=v*(1-Math.cos(2*Math.PI*i/len))*.5;power+=v*v}
 fft(re,im);const mag=new Float64Array(n/2);
 for(let i=1;i<mag.length;i++)mag[i]=Math.sqrt(re[i]**2+im[i]**2)*4/len;
 return {mag,bin:sr/n,rms:Math.sqrt(power/len)};
}
// Scan beyond the nominal semitone so a mislabeled recording is not forced to pass.
export function fundamental(x,midi,center=.27){
 const f=freq(midi),{mag,bin}=spectrum(x,center,.36,32768),peaks=[];
 for(let j=2;j<mag.length-1;j++)if(mag[j]>mag[j-1]&&mag[j]>=mag[j+1]){
   const a=Math.log(mag[j-1]+1e-15),b=Math.log(mag[j]+1e-15),c=Math.log(mag[j+1]+1e-15);
   peaks.push({hz:(j+.5*(a-c)/(a+c-2*b))*bin,amp:mag[j]});
 }
 peaks.sort((a,b)=>b.amp-a.amp);const chosen=[];
 for(const p of peaks.slice(0,28)){
   const k=Math.round(p.hz/f);if(k<1||k>8||chosen.some(q=>q.k===k))continue;
   const cents=1200*Math.log2(p.hz/(k*f));if(Math.abs(cents)>180)continue;
   chosen.push({k,cents,w:p.amp/k});
 }
 if(!chosen.length)return {hz:0,cents:null,confidence:0};
 const anchor=chosen.find(p=>p.k===1&&p.w>.055*peaks[0].amp)||chosen[0];
 const good=chosen.filter(p=>Math.abs(p.cents-anchor.cents)<12);
 const cents=good.reduce((s,p)=>s+p.w*p.cents,0)/good.reduce((s,p)=>s+p.w,0);
 return {hz:f*2**(cents/1200),cents,confidence:Math.max(...good.map(p=>p.w*p.k))/peaks[0].amp};
}
export function describe(x,midi){
 const duration=x.length/sr;let peak=0,attack=0,max=0;const env=[];
 for(let i=0;i<x.length;i+=220){let p=0;for(let j=i;j<Math.min(i+220,x.length);j++){p+=x[j]**2;peak=Math.max(peak,Math.abs(x[j]))}env.push(Math.sqrt(p/220));max=Math.max(max,env.at(-1))}
 attack=env.findIndex(v=>v>=.85*max)*220/sr;
 const probes=[fundamental(x,midi,Math.min(.29,duration*.5))];
 if(duration>.83)probes.push(fundamental(x,midi,.46),fundamental(x,midi,.64));
 const clear=probes.filter(p=>p.confidence>.15).sort((a,b)=>a.cents-b.cents);
 const pitch=clear[Math.floor(clear.length/2)]||probes[0],hz=pitch.hz||freq(midi);
 const frames=[];
 for(const t of [.035,.09,.18,.35,.65,1,1.5,2]){
  if(t>duration-.03)break;
  const width=Math.min(t*2,Math.max(.085,8/hz),2*(duration-t));
  const {mag,bin,rms}=spectrum(x,t,width,8192),h=[],mask=new Uint8Array(mag.length);
  for(let k=1;k<=16;k++){
   const rad=Math.min(.44*hz,Math.max(1.9/width,hz*k*.017));let a=0;
   for(let j=Math.max(1,Math.ceil((hz*k-rad)/bin));j<=Math.min(mag.length-1,(hz*k+rad)/bin);j++){mask[j]=1;a=Math.max(a,mag[j])}h.push(a);
  }
  let total=0,residual=0;for(let j=1;j<mag.length;j++){total+=mag[j]**2;if(!mask[j])residual+=mag[j]**2}
  frames.push({t,rms,h,noise:residual/Math.max(total,1e-18)});
 }
 return {duration,peak,attack,...pitch,probes,frames};
}
