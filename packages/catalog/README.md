# @commerce-primitives/catalog

Add the workspace dependency with `workspace:*`. CatalogReader returns matching tenant-owned variants, including disabled records. Call resolveVariants to require one enabled match per requested ID and restore request order.

```ts
import { resolveVariants } from '@commerce-primitives/catalog'
import { id } from '@commerce-primitives/util'

const rows = [{ id: 'ebook', sku: 'download', tenant: id<'tenant'>('shop'), enabled: true,
  kind: 'digital' as const, weightGrams: 0, taxClass: 'books' }]
const [book] = resolveVariants(rows, ['ebook'])
if (book?.sku !== 'download') throw Error('Missing book')
```

Use MemoryCatalogReader and testCatalogReader from `/testing` to exercise an adapter. The quote engine verifies the tenant on returned variants.
