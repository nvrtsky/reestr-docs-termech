import assert from 'node:assert/strict';
export function registryBasisOverlay(source) {
  let html = source;
  function replace(before, after) {
    assert.equal(html.split(before).length, 2, `Basis overlay anchor: ${before.slice(0,80)}`);
    html = html.replace(before, after);
  }
  replace('      this.drawerDocument = document;\n      if (index !== -1)', `      try {
        const basisLinks = await this.api('/api/v1/registry/documents/' + encodeURIComponent(id) + '/basis-links');
        if (requestId !== this.documentOpenRequestId) return;
        this.setState({basisLinks: basisLinks.items || [], basisLinksError: ''});
      } catch { if (requestId !== this.documentOpenRequestId) return; this.setState({basisLinks: [], basisLinksError: 'Не удалось загрузить связанные счета. Откройте карточку повторно.'}); }
      this.drawerDocument = document;
      if (index !== -1)`);
  replace('      roleFieldOptions,', `      basisLinks: S.basisLinks || [],
      basisLinksError: S.basisLinksError || '',
      roleFieldOptions,`);
  replace('          <sc-if value="{{ doc.hasRelatedDealLinks }}"', `<section aria-label="Связанные счета" style="margin-top:12px;padding:12px;border:1px solid #dbeafe;border-radius:8px;">
            <div style="font-weight:600;">Основание для счетов</div>
            <sc-for list="{{ basisLinks }}" as="basisLink"><a href="{{ basisLink.url }}" target="_blank" rel="noopener noreferrer" style="display:block;margin-top:8px;">{{ basisLink.label }} ↗</a></sc-for>
            <sc-if value="{{ basisLinksError }}"><p role="status">{{ basisLinksError }}</p></sc-if>
          </section>
          <sc-if value="{{ doc.hasRelatedDealLinks }}"`);
  return html;
}
