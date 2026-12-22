// Library and file thumbnails as plain lazy images: the browser caches and schedules them, and the SDK asks again for a
// library picture that is not ready yet.
export function thumbnails(api) {
  const address = key => {
    const [source, id] = key.split(':')
    return api.app.url(source === 'library' ? `/api/images/${id}/thumbnail` : `/api/files/${id}/thumbnail`)
  }
  return {
    address,
    /** Shows the thumbnail of `key` ('library:<hash>' or 'files:<id>') in `container`; the same key keeps its image. */
    into(container, key) {
      const old = container.querySelector(':scope > img')
      if (old?.dataset.key === key) return
      old?.remove()
      const image = document.createElement('img')
      image.alt = ''; image.dataset.key = key; image.loading = 'lazy'; image.decoding = 'async'; image.draggable = false
      image.onload = () => image.classList.add('loaded')
      if (key.startsWith('files:')) image.onerror = () => image.remove()
      image.src = address(key)
      container.prepend(image)
    },
  }
}
