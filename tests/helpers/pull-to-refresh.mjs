/** Exercise the same downward touch gesture as the web/native scroll container. */
export async function pullToRefresh(page, testId = 'customer-scroll') {
  const scroll = page.getByTestId(testId);
  await scroll.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await scroll.evaluate(element => {
    const touch = y => new Touch({ identifier: 1, target: element, clientX: 30, clientY: y, pageX: 30, pageY: y, screenX: 30, screenY: y });
    for (const [type, y] of [['touchstart', 40], ['touchmove', 150], ['touchend', 150]]) {
      const point = touch(y);
      element.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
        touches: type === 'touchend' ? [] : [point], changedTouches: [point], targetTouches: type === 'touchend' ? [] : [point] }));
    }
  });
}
