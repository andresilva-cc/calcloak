try {
  var l = localStorage.getItem('calcloak_locale');
  if (l === 'pt-BR' || l === 'en-US') {
    document.documentElement.lang = l;
  }
} catch (e) {}
