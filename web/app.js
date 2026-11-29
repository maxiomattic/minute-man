// Placeholder; the real app is being written. Build-time constants: __VERSION__, __BUILT_AT__, __COMMIT__.
document.getElementById('app').textContent = `Minute Man ${typeof __VERSION__ !== 'undefined' ? __VERSION__ : 'dev'}`;
