import { renderScore } from './engine.mjs';

self.onmessage = ({data: score}) => {
  const {left,right} = renderScore(score,44100,{stereo:true});
  self.postMessage({left,right},[left.buffer,right.buffer]);
};
