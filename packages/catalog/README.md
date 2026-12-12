# @commerceworker/catalog

Add the workspace dependency with `workspace:*`. CatalogReader returns matching tenant-owned variants, including disabled records. Call resolveVariants to require one enabled match per requested ID and restore request order. Pass the trusted request tenant as the third argument: rows owned by another tenant are refused.

resolveVariants throws VariantNotFoundError when a requested ID has no row and VariantUnavailableError when a row is disabled. Both have code `invalid` and list the affected IDs in `variantIds`. A malformed, duplicate, unrequested or foreign row, or a duplicate requested ID, throws a plain `CommerceError('invalid')`. More than `limit` (default 100) IDs or rows throws `capacity`.

```ts
import { resolveVariants } from '@commerceworker/catalog'
import { id } from '@commerceworker/util'

const rows = [{ id: 'ebook', sku: 'download', tenant: id<'tenant'>('shop'), enabled: true,
  kind: 'digital' as const, weightGrams: 0, taxClass: 'books' }]
const [book] = resolveVariants(rows, ['ebook'], 'shop')
if (book?.sku !== 'download') throw Error('Missing book')
```

Use MemoryCatalogReader and testCatalogReader from `/testing` to exercise an adapter. The suite requires a reader to accept 100 IDs per call and refuse 101 with `capacity`. The quote engine verifies the tenant on returned variants.
