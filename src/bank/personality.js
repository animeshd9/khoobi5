// 25 Likert items (1 = strongly disagree … 5 = strongly agree).
// 8 items are reverse-scored, which lets us compute a consistency indicator.
export const TRAITS = {
  C: 'Conscientiousness',
  O: 'Ownership',
  P: 'Composure under pressure',
  L: 'Collaboration',
  A: 'Ambiguity tolerance',
  I: 'Integrity',
  G: 'Learning orientation',
}

export const PERSONALITY = [
  { id:'p01', trait:'C', reverse:false, text:'I keep a written record of what I change in production.' },
  { id:'p02', trait:'C', reverse:false, text:'I finish what I start, even after the interesting part is over.' },
  { id:'p03', trait:'C', reverse:true,  text:'I often leave tasks half-done and move on to something new.' },
  { id:'p04', trait:'C', reverse:false, text:'I check my own work before handing it to someone else.' },
  { id:'p05', trait:'O', reverse:false, text:'When something breaks and nobody owns it, I step in.' },
  { id:'p06', trait:'O', reverse:true,  text:'I wait for someone else to confirm before acting on an obvious problem.' },
  { id:'p07', trait:'O', reverse:false, text:'I take responsibility for failures in my area without being asked.' },
  { id:'p08', trait:'O', reverse:false, text:'I escalate early when a task is slipping.' },
  { id:'p09', trait:'P', reverse:false, text:'I stay calm and methodical during an outage.' },
  { id:'p10', trait:'P', reverse:true,  text:'Under pressure I skip verification steps to move faster.' },
  { id:'p11', trait:'P', reverse:false, text:'I can decide with incomplete information and revise the decision later.' },
  { id:'p12', trait:'P', reverse:true,  text:'I sleep badly the night before a risky change.' },
  { id:'p13', trait:'L', reverse:false, text:'I explain technical decisions to non-technical colleagues without condescension.' },
  { id:'p14', trait:'L', reverse:true,  text:'I would rather be right than be seen as a team player.' },
  { id:'p15', trait:'L', reverse:false, text:'I give credit publicly and criticism privately.' },
  { id:'p16', trait:'L', reverse:false, text:'I push back on a bad idea, even when it is the senior person’s idea.' },
  { id:'p17', trait:'A', reverse:false, text:'I am comfortable operating without clear requirements.' },
  { id:'p18', trait:'A', reverse:true,  text:'I need a complete specification before I can begin.' },
  { id:'p19', trait:'A', reverse:false, text:'I enjoy untangling unfamiliar systems.' },
  { id:'p20', trait:'A', reverse:true,  text:'I prefer the same tasks repeated with predictable outcomes.' },
  { id:'p21', trait:'I', reverse:false, text:'I report my own mistakes before anyone notices them.' },
  { id:'p22', trait:'I', reverse:true,  text:'I would quietly ignore a policy if it slowed delivery.' },
  { id:'p23', trait:'I', reverse:false, text:'I would raise a security concern even if it delays a release.' },
  { id:'p24', trait:'G', reverse:false, text:'I read postmortems from incidents I was not involved in.' },
  { id:'p25', trait:'G', reverse:false, text:'I learn a tool deeply before trusting it in production.' },
]
