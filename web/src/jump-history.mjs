// Explicit reading jumps use PDF coordinates or publication CFIs. Continuous
// scrolling and ordinary page turns do not push entries into this history.
export function createJumpHistory({capture, restore, changed, report}) {
  const past = [], future = [];
  let version = 0, busy = false;
  const render = () => changed(past.at(-1),future.at(-1),busy);
  function push(stack, position) {
    if (!position) return;
    const last = stack.at(-1);
    if (last && last.key === position.key) return;
    stack.push(position);
    if (stack.length>64) stack.shift();
  }
  function remember() {
    const position = capture();
    if (!position) return;
    version++;
    busy = false;
    push(past,position);
    future.length = 0;
    render();
  }
  async function move(forward) {
    const stack = forward ? future : past, target = stack.at(-1);
    if (busy || !target) return;
    const origin = capture(), id = ++version;
    const current = () => id === version;
    busy = true; render();
    try {
      await restore(target,current);
      if (!current()) return;
      stack.pop();
      push(forward ? past : future,origin);
    } catch (error) { if (current()) report("无法返回阅读位置："+error.message); }
    finally { if (current()) { busy=false; render(); } }
  }
  function reset() {
    version++;
    busy=false; past.length=0; future.length=0; render();
  }
  return {reset,remember,back:()=>move(false),forward:()=>move(true)};
}
