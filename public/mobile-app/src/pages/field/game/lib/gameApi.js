import { fieldApi } from '@/api/fieldClient';

export const gameApi = {
  bootstrap: () => fieldApi.get('/game/bootstrap'),
  day: () => fieldApi.get('/game/day'),
  map: () => fieldApi.get('/game/map'),
  startJob: (job_key = 'weld') => fieldApi.post('/game/job/start', { job_key }),
  finishJob: (body) => fieldApi.post('/game/job/finish', body),
  setCallsign: (callsign) => fieldApi.post('/game/callsign', { callsign }),
  suggestCallsigns: () => fieldApi.get('/game/callsign/suggestions'),
};

export const ART = (rel) => `/game/art/${rel.replace(/^\//, '')}`;
