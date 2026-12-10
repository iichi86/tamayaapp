/** The SVG web renderer cannot use Android touch sounds in offline browser fixtures. */
export default {
  playTouchSound(): never { throw new Error('An Android SVG touch-sound module was invoked in a web fixture.'); },
};
