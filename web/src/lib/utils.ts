import { createCn } from "cn/engine"
import tables from "./cn-tables"

/**
 * Class-name merging that knows our own type scale. The tables are compiled ahead of time from
 * cn.config.mjs (see there to change them): building them in the browser with `cn/config` put the
 * whole default config and its compiler on every page (about 130 KB, 16 KB gzipped).
 */
export const cn = createCn(tables)
