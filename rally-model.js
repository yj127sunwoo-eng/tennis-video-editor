'use strict';
const RallyModel = (() => {
  // 라벨이 있는 샘플의 움직임과 타구음에서 얻은 계수. 영상·시간표는 앱에 포함하지 않는다.
  const weights = [
    0.037048576, 0.075130118, -0.018530486, -0.016343507, -0.04593842, 0.046611144,
    0.069827626, 0.119177693, -0.118417213, 0.093114993, -0.05104112, 0.064909625,
    -0.034532548, -0.002645955, -0.097026896, 0.082163209, -0.046913021, 0.064604493,
    0.046018164, -0.178315763, -0.064511051, 0.369342893, 0.007520076, 0.070373792,
    0.202935539, -0.187087012, 0.090432558, 0.518952487, 0.307310491, 0.227426813,
    0.808434324, -0.025487426, 0.167484486, -0.170020833, -0.357436302, -0.232044411,
    0.685805383
  ];
  const mean = [
    1.240833673, 1.383865989, 1.095946416, 0.138627411, 0.043182159, -48.666437487,
    1.239007565, 1.465108302, 1.007611035, 0.216259965, 0.070819017, -46.45996659,
    1.242648701, 1.47034159, 1.009218463, 0.216036175, 0.071897426, -46.483365458,
    1.239380726, 1.657278552, 0.813295727, 0.484738718, 0.177333397, -41.242870513,
    1.237767979, 1.811037027, 0.67873454, 0.825058586, 0.326443664, -36.923600017,
    1.236200415, 1.998933845, 0.555162711, 1.35487318, 0.595413858, -32.577391169
  ];
  const scale = [
    0.543303436, 0.588334551, 0.518952495, 0.30120173, 0.168562781, 7.521756071,
    0.522990959, 0.595728291, 0.481521207, 0.381874691, 0.213210556, 7.844960471,
    0.532879455, 0.607003447, 0.489897388, 0.382251778, 0.214598067, 7.898932585,
    0.477728895, 0.631599548, 0.391601973, 0.550502759, 0.326910787, 7.888298332,
    0.440591343, 0.660115177, 0.332745066, 0.61505778, 0.411258098, 6.946037537,
    0.407153803, 0.690762877, 0.289969953, 0.545217458, 0.469955202, 4.702210415
  ];
  const spans = [[-1,1],[-4,0],[0,4],[-6,6],[-12,12],[-24,24]];

  function features(motion, audio) {
    const step=Motion.BIN;
    const bins = threshold => {
      const out = new Float32Array(motion.length);
      for (const t of Detect.findHits(audio, threshold)) {
        const i=Math.floor(t/step);
        if (i<out.length) out[i]++;
      }
      return out;
    };
    const soft=bins(15), loud=bins(23), framesPerBin=Math.round(step/Detect.HOP);
    const peaks=Float32Array.from(motion,(_,i)=>
      Math.max(-100,...audio.subarray(i*framesPerBin,(i+1)*framesPerBin)));
    return Array.from(motion,(_,i)=>{
      const row=[];
      for (const [before,after] of spans) {
        const start=Math.max(0,i+before), end=Math.min(motion.length,i+after+1);
        const active=motion.subarray(start,end);
        row.push(
          active.reduce((sum,x)=>sum+Math.log1p(x*200),0)/active.length,
          Math.log1p(200*Math.max(...active)),
          Math.log1p(200*Math.min(...active)),
          Math.log1p(soft.subarray(start,end).reduce((sum,x)=>sum+x,0)),
          Math.log1p(loud.subarray(start,end).reduce((sum,x)=>sum+x,0)),
          Math.max(...peaks.subarray(start,end))
        );
      }
      return row;
    });
  }

  function recover(motion, audio, duration) {
    const result=[];
    const step=Motion.BIN, minimumScore=Math.log(0.70/0.30);
    features(motion,audio).forEach((row,i)=>{
      const score=row.reduce((sum,x,j)=>sum+weights[j]*(x-mean[j])/scale[j],weights.at(-1));
      const start=i*step, end=Math.min(duration,start+step);
      if (score<minimumScore || end<=start) return;
      const previous=result.at(-1);
      if (previous && start-previous.end<=1) previous.end=end;
      else result.push({start,end});
    });
    return result.filter(range=>range.end-range.start>=2);
  }

  return {features,recover};
})();
