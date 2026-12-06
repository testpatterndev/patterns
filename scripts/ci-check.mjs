// CI gate for the patterns repo. Fails (exit 1) on any of:
//   - YAML parse / missing required fields
//   - a top-level pattern or purview.regexes[].pattern that does not compile as a regex
//     (checked for EVERY pattern regardless of its type field — keyword_list &c. included)
//   - double-escaped regex (\\b instead of \b)
//   - |top500 generator token left in a regex
//   - a purview validators[].ref that is not a real MS validator function nor a local definition
//   - a should_match that no regex in the file matches, or a should_not_match that the
//     top-level pattern matches (filter-documented negatives are reported as warnings only)
//   - a collection member (data/collections/**/*.yaml patterns list, recursive like
//     compile.js walkDir) that does not reference an existing pattern slug (dangling member)
//   - an active pattern without complete classification reasoning, titled references or a regulation
//   - a package block (data/blocks/*.json) that is malformed, names an unknown or deprecated
//     pattern, or overlaps another block (scripts/lib/blocks.mjs)
//     (scripts/lib/classification.mjs; SIT-Reference is generated from them)
//   - a collection member that references a status: deprecated pattern (warning only —
//     deprecated patterns stay in the catalog for discovery, but a new pack shouldn't
//     silently ship one without the pack author noticing)
// Usage: node scripts/ci-check.mjs
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { purviewBanned } from './lib/purview-banned.mjs'
import { emulateKeep, expandScopedI } from './lib/boost-to-js.mjs'
import { validateCustomisations } from './lib/customisation.mjs'
import { loadIdentifiers, validateIdentifier, renderIdentifierDocs } from './lib/identifiers.mjs'
import { validateClassification, validateFiveEyes, validateIdcf, validateReferences, validateRegulations } from './lib/classification.mjs'
import { validateBlocks } from './lib/blocks.mjs'
import { purviewExportedRegex } from './lib/purview-export-length.mjs'

const BASE = fileURLToPath(new URL('..', import.meta.url))

// Never attach the local noise filter here: for a DFV service a "key office location" entry
// *is* the confidential address, and BEC/payroll-redirect content names the organisation by design.
const LOCAL_NOISE_FORBIDDEN = new Set([
  'au-dfv-confidential-address',
  'global-top500-142-supplier-bank-change-requests',
  'bank-account-with-payment-authorisation-token',
  'global-top500-081-payroll-bank-account-details',
  // Every payment line in an ABA file carries the organisation's own trace account and remitter
  // name, so a local noise entry for its own banking would hide genuine payment files.
  'au-bulk-payment-file-aba-bpay-eft'
])
const patDir = join(BASE, 'data', 'patterns')
const kwDir = join(BASE, 'data', 'keywords')
const REQUIRED = ['schema', 'name', 'slug', 'type', 'confidence', 'jurisdictions', 'regulations', 'data_categories', 'test_cases']
const KW_TYPES = new Set(['keyword_list', 'keyword_dictionary'])
const PACKAGE_TAG_SCHEMA = 'testpattern.package-tags.v1'
const CLASSIFIER_ID_SCHEMA = 'testpattern.classifier-ids.v1'
const CLASSIFIER_ID_PATTERN = /^TP-\d{5}$/
const PACKAGE_COMPONENT_TIERS = new Set(['small', 'medium', 'large'])
const PACKAGE_SECTORS = new Set(['generic-enterprise', 'public-sector', 'legal-investigations', 'healthcare', 'financial-services', 'education', 'critical-infrastructure'])
const PACKAGE_ADDONS = new Set(['ai-readiness', 'payment-card-pci', 'credentials-secrets', 'health-phi', 'legal-privilege', 'critical-infrastructure', 'student-child-data', 'qld-government-full', 'energy-utility', 'utility-customer', 'water-utility', 'qld-council-full'])
const PACKAGE_LABEL_DOMAINS = new Set(['privacy', 'financial', 'health', 'legal', 'security', 'government', 'education', 'children', 'infrastructure', 'ai', 'business', 'investigations', 'privilege', 'payment', 'fraud', 'credentials', 'clinical', 'operational-technology', 'environment'])
const PACKAGE_DEPLOYMENT_PRIORITIES = new Set(['starter', 'standard', 'expanded', 'discovery'])

// Built-in Func_* validators are rejected by Purview when referenced in custom RulePack XML
// (<Regex validators="...">) and are stripped by the exporter — see docs/checksum-validator-semantics.md.
// Only inline local validators (purview.validators[]) may be referenced.

const kwSlugs = new Set()
const patternSlugs = new Set()
const deprecatedSlugs = new Set()
// Deprecated patterns' replaced_by targets, checked once every slug is known
const replacedBy = []
const errors = [], warns = []

// Purview (Boost.RegEx) is case-sensitive by default (measured on dev-tenant, bc6255bc9e / f0c61ecf51).
// Match case-sensitively unless (?i) / (?is) / (?im) is explicitly authored on the regex (or case_sensitive: false).
// \K and scoped (?i:...) are translated by lib/boost-to-js.mjs (shared with verify-pattern-testcases).
const toRe = (src, caseSensitive = true) => { let b = String(src), cs = caseSensitive !== false; if (b.startsWith('(?-i)')) { b = b.slice(5); cs = true } let fl = ''; const m = b.match(/^\(\?([ims]+)\)/); if (m) { b = b.slice(m[0].length); if (m[1].includes('i')) cs = false; if (m[1].includes('s')) fl += 's'; if (m[1].includes('m')) fl += 'm' } if (!cs) fl = 'i' + fl; return new RegExp(expandScopedI(emulateKeep(b)), fl) }

function hasUnflaggedCaseSpecificLetters(src) {
  if (/^\(\?[ims]*i/.test(src) || /^\(\?-i\)/.test(src)) return false
  const noScoped = String(src).replace(/\\[bdswBDSWnrtxu0-9]/g, '').replace(/\(\?i:[^)]*\)/g, '')
  const outside = noScoped.replace(/\[(?:[^\]\\]|\\.)*\]/g, '[]')
  if (/[A-Za-z]/.test(outside)) return true
  const classes = [...noScoped.matchAll(/\[(?:[^\]\\]|\\.)*\]/g)].map(m => m[0])
  return classes.some(c => {
    const clean = c.replace(/\\[bdswBDSWnrtxu]/g, '')
    return (/[A-Z]/.test(clean) !== /[a-z]/.test(clean))
  })
}

// Build kwSlugs (used by the pattern loop below for keyword_list/shared-dict reference
// checks) and validate each dictionary's own {{CUSTOMISE:*}} declarations. This must run
// BEFORE the pattern loop so kwSlugs is fully populated when validateCustomisations checks
// pattern-side dictionary-subset targets against it.
for (const kf of readdirSync(kwDir).filter(f => f.endsWith('.yaml'))) {
  kwSlugs.add(kf.replace('.yaml', ''))
  let d
  try { d = yaml.load(readFileSync(join(kwDir, kf), 'utf-8')) }
  catch (e) { errors.push(`${kf}: YAML parse — ${e.message.split('\n')[0]}`); continue }
  if (!d || typeof d !== 'object' || Array.isArray(d)) { errors.push(`${kf}: dictionary must be a YAML mapping`); continue }
  for (const msg of validateCustomisations(d, { isDictionary: true })) errors.push(`${d.slug ?? kf}: ${msg}`)
  for (const t of d.keywords ?? []) {
    const txt = typeof t === 'string' ? t : String(t?.text ?? '')
    if (txt.length > 50) errors.push(`${d.slug ?? kf}: keyword term '${txt.slice(0, 30)}...' is ${txt.length} chars — Purview XML <Term> max is 50`)
  }
}

// Identifier type registry (data/identifiers/*.yaml). Every definition must be fully
// documented (what it is, labels, public format evidence, fallback, replacement steps and
// overlay validation) — see scripts/lib/identifiers.mjs. Loaded before the pattern loop so
// identifier-format customisation entries can be checked against it.
const identifiers = loadIdentifiers(join(BASE, 'data', 'identifiers'))
for (const [k, d] of identifiers) for (const msg of validateIdentifier(d)) errors.push(`identifier ${k}: ${msg}`)
const identifierUsage = new Map()

// Purview (Boost.RegEx) banned constructs — patterns with a purview block fail CI; others
// warn. Implementation and the live upload evidence behind each rule live in
// scripts/lib/purview-banned.mjs (tested by scripts/lib/__tests__/purview-banned.test.mjs).

for (const f of readdirSync(patDir).filter(f => f.endsWith('.yaml'))) {
  let p
  try { p = yaml.load(readFileSync(join(patDir, f), 'utf-8')) }
  catch (e) { errors.push(`${f}: YAML parse — ${e.message.split('\n')[0]}`); continue }
  for (const k of REQUIRED) if (!(k in p)) errors.push(`${f}: missing field '${k}'`)
  if (typeof p.name === 'string' && p.name.includes('#')) errors.push(`${f}: pattern name '${p.name}' must not contain '#' (breaks Microsoft Purview Export-ContentExplorerData -TagName REST query URIs)`)
  if ('pattern_class' in p && !['identifier', 'concept', 'marking'].includes(p.pattern_class)) errors.push(`${f}: pattern_class must be identifier|concept|marking, got '${p.pattern_class}'`)
  if ('status' in p && !['active', 'deprecated'].includes(p.status)) errors.push(`${f}: status must be active|deprecated, got '${p.status}'`)
  if (p.status === 'deprecated' && !(typeof p.deprecation_reason === 'string' && p.deprecation_reason.trim())) errors.push(`${f}: deprecated pattern requires a non-empty deprecation_reason`)
  if ('deprecation_reason' in p && p.status !== 'deprecated') errors.push(`${f}: deprecation_reason present but status is not 'deprecated'`)
  if ('replaced_by' in p) {
    if (p.status !== 'deprecated') errors.push(`${f}: replaced_by present but status is not 'deprecated'`)
    else replacedBy.push({ f, slug: p.slug, target: p.replaced_by })
  }
  for (const msg of validateCustomisations(p, { kwSlugs, isDictionary: false, identifiers })) errors.push(`${p.slug ?? f}: ${msg}`)
  for (const c of Array.isArray(p.customisation) ? p.customisation : []) {
    if (c?.kind === 'identifier-format' && c.identifier && p.status !== 'deprecated') {
      if (!identifierUsage.has(c.identifier)) identifierUsage.set(c.identifier, [])
      identifierUsage.get(c.identifier).push(p.slug)
    }
  }
  if ('identifier_dependencies' in p) errors.push(`${p.slug ?? f}: identifier_dependencies is superseded — declare customisation entries of kind identifier-format referencing data/identifiers/`)
  if (p.status !== 'deprecated') {
    if (p.license !== 'MIT') errors.push(`${p.slug ?? f}: active pattern license must be 'MIT', got '${p.license}'`)
    if (!p.purview) errors.push(`${p.slug ?? f}: active pattern is missing 'purview' block`)
    const VALID_EXPORTS = new Set(['purview_xml', 'yaml', 'regex_copy'])
    if (!Array.isArray(p.exports) || !p.exports.length) errors.push(`${p.slug ?? f}: active pattern must declare non-empty 'exports'`)
    else for (const ex of p.exports) if (!VALID_EXPORTS.has(ex)) errors.push(`${p.slug ?? f}: invalid export target '${ex}' (must be purview_xml|yaml|regex_copy)`)
    for (const msg of validateClassification(p)) errors.push(`${p.slug ?? f}: ${msg}`)
    for (const msg of validateIdcf(p)) errors.push(`${p.slug ?? f}: ${msg}`)
    for (const msg of validateFiveEyes(p)) errors.push(`${p.slug ?? f}: ${msg}`)
    for (const msg of validateReferences(p)) errors.push(`${p.slug ?? f}: ${msg}`)
    for (const msg of validateRegulations(p)) errors.push(`${p.slug ?? f}: ${msg}`)
  }
  if (typeof p.slug === 'string') patternSlugs.add(p.slug)
  if (typeof p.slug === 'string' && p.status === 'deprecated') deprecatedSlugs.add(p.slug)

  // Purview has three confidence levels: low = 65, medium = 75, high = 85 (MS Learn, 'Learn about
  // sensitive information types'). Other numbers are silently banded (<=65 low, 66-75 medium,
  // 76-100 high), so e.g. a 95 tier is indistinguishable from 85 - require the canonical values.
  const PURVIEW_LEVELS = [65, 75, 85]
  if (p.purview && p.status !== 'deprecated') {
    const rc = p.purview.recommended_confidence
    if (rc !== undefined && !PURVIEW_LEVELS.includes(rc)) errors.push(`${p.slug ?? f}: purview.recommended_confidence must be 65|75|85 (low|medium|high), got ${rc}`)
    // DLP-only: unique instances a DLP rule needs before it matches (SIT-Reference "DLP Min Matches").
    const dm = p.purview.recommended_dlp_min_matches
    if (dm !== undefined && !(Number.isInteger(dm) && dm >= 1)) errors.push(`${p.slug ?? f}: purview.recommended_dlp_min_matches must be an integer >= 1, got ${dm}`)
    for (const tier of p.purview.pattern_tiers ?? []) if (!PURVIEW_LEVELS.includes(tier.confidence_level)) errors.push(`${p.slug ?? f}: pattern_tiers confidence_level must be 65|75|85 (low|medium|high), got ${tier.confidence_level}`)
    if (rc !== undefined && (p.purview.pattern_tiers ?? []).length > 0) {
      const tiers = p.purview.pattern_tiers
      const hasEnforce = tiers.some(t => t.discovery_only !== true)
      const tiersAtRc = tiers.filter(t => t.confidence_level === rc)
      if (!tiersAtRc.length) errors.push(`${p.slug ?? f}: purview.recommended_confidence ${rc} is not an exported tier`)
      else if (hasEnforce && tiersAtRc.every(t => t.discovery_only === true)) errors.push(`${p.slug ?? f}: purview.recommended_confidence ${rc} points only to discovery_only tier(s) while enforce tiers exist`)
    }
    for (const kw of p.purview.keywords ?? []) {
      for (const g of kw.groups ?? []) {
        for (const t of g.terms ?? []) {
          const txt = typeof t === 'string' ? t : String(t?.text ?? '')
          if (txt.length > 50) errors.push(`${p.slug ?? f}: ${kw.id} term '${txt.slice(0, 30)}...' is ${txt.length} chars — Purview XML <Term> max is 50`)
        }
      }
    }
    for (const flt of p.purview.filters ?? []) {
      if (flt.type !== 'AllDigitsSameFilter' && flt.type !== 'TextMatchFilter') {
        errors.push(`${p.slug ?? f}: purview.filters type '${flt.type}' is not exported to Purview XML — wire a purview.regexes / purview.keywords NOT-group instead`)
      }
    }
  }
  // Purview has no tier-level count and the exporter ignores one, so a count on the tier
  // would silently ship looser than written. Counts belong on a match node: to require N
  // primary hits, add { ref: <id_match>, min_count: N, unique_results: true } to matches.
  for (const [i, tier] of (p.purview?.pattern_tiers ?? []).entries()) {
    for (const key of ['min_count', 'unique_results']) {
      if (key in tier) errors.push(`${p.slug ?? f}: pattern_tiers[${i}].${key} is not exported; put it on a match node (e.g. { ref: <id_match>, ${key}: ... })`)
    }
  }

  // local_noise_filter opts a tier in to the per-tenant Local Noise Exclusion dictionary
  // (customer's own ABN, phones, mailboxes, office street line, remit-to banking). 65 stays
  // unfiltered so discovery still reports those values, and protected-location and fraud
  // detectors must never be able to hide a match behind an organisation-identity entry.
  for (const tier of p.purview?.pattern_tiers ?? []) {
    if (!('local_noise_filter' in tier)) continue
    if (tier.local_noise_filter !== true) errors.push(`${p.slug ?? f}: local_noise_filter must be true when present, got ${JSON.stringify(tier.local_noise_filter)}`)
    else if (!(tier.confidence_level > 65)) errors.push(`${p.slug ?? f}: local_noise_filter is only allowed on tiers above 65 (got ${tier.confidence_level})`)
    else if (LOCAL_NOISE_FORBIDDEN.has(p.slug)) errors.push(`${p.slug}: local_noise_filter is forbidden on this pattern (protected location or fraud detector)`)
  }

  const idMatchIds = new Set((p.purview?.pattern_tiers ?? []).map(t => t.id_match).filter(Boolean))
  const regexes = []
  if (typeof p.pattern === 'string') regexes.push({ id: 'TOP', src: p.pattern })
  for (const r of p.purview?.regexes ?? []) if (typeof r.pattern === 'string') regexes.push({ id: r.id, src: r.pattern })

  // Per-regex validation runs for EVERY collected regex (top-level + all purview.regexes),
  // regardless of p.type — keyword_list/keyword_dictionary purview phrase regexes ship to the
  // tenant exactly like regex-typed ones do, so they get the same gate. Compilation results
  // are kept for the test-case execution below (compiled once, not twice).
  const compiled = []
  for (const { id, src } of regexes) {
    try { compiled.push(toRe(src, p.case_sensitive)) }
    catch (e) { errors.push(`${p.slug}: ${id} regex does not compile — ${e.message.split('\n')[0]}`) }
    if (/\\\\[bdswWDSnrt]/.test(src)) errors.push(`${p.slug}: ${id} double-escaped regex`)
    if (/\|top500\)/.test(src)) errors.push(`${p.slug}: ${id} contains |top500 generator token`)
    if (p.status !== 'deprecated' && p.case_sensitive !== true && hasUnflaggedCaseSpecificLetters(src)) {
      errors.push(`${p.slug}: ${id} contains case-specific letters without explicit (?i) or (?-i) — Purview is case-sensitive by default; state the case rule explicitly`)
    }
    for (const bad of purviewBanned(src)) {
      const msg = `${p.slug}: ${id} Purview-banned construct — ${bad}`
      if (p.purview) errors.push(msg); else warns.push(msg)
    }
    // Purview hard limit, enforced at tenant rule-package upload ("Patterns cannot exceed a
    // maximum length of 1024 characters") — purviewBanned() covers constructs, not length.
    // Observed live: global-bip39-seed-phrase 1.3.2's flat branch expansion (8427 chars).
    if (src.length > 1024) {
      const msg = `${p.slug}: ${id} regex is ${src.length} chars — Purview rejects patterns over 1024`
      if (p.purview) errors.push(msg); else warns.push(msg)
    } else {
      // The exporter's PDF rewrite (spaces → \s+, . → [\s\S], ...) lengthens it before upload.
      const exported = purviewExportedRegex(src).length
      if (exported > 1024) {
        const msg = `${p.slug}: ${id} regex is ${src.length} chars in source but ${exported} after the exporter's PDF rewrite — Purview rejects patterns over 1024`
        if (p.purview) errors.push(msg); else warns.push(msg)
      }
    }
  }
  for (const kl of p.corroborative_evidence?.keyword_lists ?? []) if (!kwSlugs.has(kl)) errors.push(`${p.slug}: missing keyword_list '${kl}'`)
  for (const sk of p.purview?.shared_keywords ?? []) if (sk.dict && !kwSlugs.has(sk.dict)) errors.push(`${p.slug}: missing shared dict '${sk.dict}'`)
  const localVal = new Set((p.purview?.validators ?? []).map(v => v.id))
  for (const r of p.purview?.regexes ?? []) for (const v of r.validators ?? [])
    if (v.ref && !localVal.has(v.ref)) errors.push(`${p.slug}: validator ref '${v.ref}' is not a local purview.validators[] definition (Purview rejects Func_* in custom rulepacks — see docs/checksum-validator-semantics.md)`)

  // test-case execution (uses the `compiled` array built during per-regex validation above)
  const top = (typeof p.pattern === 'string') ? (() => { try { return toRe(p.pattern, p.case_sensitive) } catch { return null } })() : null
  // keyword_proximity uses keyword+proximity detection (not a single regex), so don't
  // regex-test its cases here. keyword_list/dictionary with no compiled regex: skip too.
  if (p.type === 'keyword_proximity' || p.type === 'trainable_classifier') continue
  if (KW_TYPES.has(p.type)) {
    // keyword_list/dictionary: detection is the keywords array (not the purview phrase regexes)
    const terms = (p.keywords ?? []).map(t => String(t).toLowerCase().trim()).filter(Boolean)
    if (!terms.length) continue
    for (const tc of p.test_cases?.should_match ?? []) { const v = String(tc.value).toLowerCase(); if (!terms.some(t => v.includes(t))) errors.push(`${p.slug}: keyword_list should_match has no listed keyword — ${JSON.stringify(tc.value).slice(0, 50)}`) }
    for (const tc of p.test_cases?.should_not_match ?? []) { const v = String(tc.value).toLowerCase(); if (terms.some(t => v.includes(t))) errors.push(`${p.slug}: keyword_list should_not_match contains a listed keyword — ${JSON.stringify(tc.value).slice(0, 50)}`) }
    continue
  }
  for (const tc of p.test_cases?.should_match ?? []) if (compiled.length && !compiled.some(re => re.test(String(tc.value)))) errors.push(`${p.slug}: should_match not matched — ${JSON.stringify(tc.value).slice(0, 60)}`)
  // should_not_match matching the top-level is covered tier-aware by
  // scripts/verify-pattern-testcases.mjs (hard failure for untiered patterns, discovery-aware
  // warning for gated ones), which runs as its own CI gate — no need to duplicate it here.
}

// ── Identifier guide freshness: docs/identifiers.md is generated from the registry ──
{
  const docPath = join(BASE, 'docs', 'identifiers.md')
  const want = renderIdentifierDocs(identifiers, identifierUsage)
  if (identifiers.size && (!existsSync(docPath) || readFileSync(docPath, 'utf-8').replace(/\r\n/g, '\n') !== want)) {
    errors.push('docs/identifiers.md is stale — run `npm run build-identifier-docs` and commit the result')
  }
  for (const k of identifiers.keys()) if (!identifierUsage.has(k)) warns.push(`identifier ${k}: defined but not referenced by any classifier`)
}

// ── Package tag coverage: every pattern must have first-class package metadata ──
const asArray = value => Array.isArray(value) ? value : (value === undefined || value === null ? [] : [value])
const invalidListValues = (values, allowed) => asArray(values).filter(value => !allowed.has(value))
const packageTagsPath = join(BASE, 'data', 'package-tags.json')
if (!existsSync(packageTagsPath)) {
  errors.push('data/package-tags.json missing — every pattern must have package_tags metadata')
} else {
  let packageTags
  try { packageTags = JSON.parse(readFileSync(packageTagsPath, 'utf-8')) }
  catch (e) { errors.push(`data/package-tags.json parse error — ${e.message.split('\n')[0]}`) }

  if (packageTags) {
    if (packageTags.schema !== PACKAGE_TAG_SCHEMA) errors.push(`data/package-tags.json schema must be ${PACKAGE_TAG_SCHEMA}`)
    const componentIds = new Set(asArray(packageTags.components).map(component => component?.id).filter(Boolean))
    const rows = packageTags.patterns || {}
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) {
      errors.push('data/package-tags.json must contain a patterns object')
    } else {
      for (const slug of patternSlugs) {
        const tags = rows[slug]
        if (!tags) {
          errors.push(`${slug}: missing package_tags row`)
          continue
        }
        const primary = tags.primary_component
        const components = asArray(tags.components)
        if (!primary || !componentIds.has(primary)) errors.push(`${slug}: invalid primary_component '${primary}'`)
        if (!components.length) errors.push(`${slug}: package_tags.components must be non-empty`)
        if (primary && !components.includes(primary)) errors.push(`${slug}: package_tags.components must include primary_component '${primary}'`)
        for (const component of components) if (!componentIds.has(component)) errors.push(`${slug}: invalid package component '${component}'`)
        if (!PACKAGE_COMPONENT_TIERS.has(tags.component_tier)) errors.push(`${slug}: invalid component_tier '${tags.component_tier}'`)
        const invalidSectors = invalidListValues(tags.sectors, PACKAGE_SECTORS)
        const invalidAddons = invalidListValues(tags.addons, PACKAGE_ADDONS)
        const invalidDomains = invalidListValues(tags.label_domains, PACKAGE_LABEL_DOMAINS)
        const invalidPriorities = invalidListValues(tags.deployment_priority, PACKAGE_DEPLOYMENT_PRIORITIES)
        if (invalidSectors.length) errors.push(`${slug}: invalid package_tags.sectors ${invalidSectors.join(',')}`)
        if (invalidAddons.length) errors.push(`${slug}: invalid package_tags.addons ${invalidAddons.join(',')}`)
        if (invalidDomains.length) errors.push(`${slug}: invalid package_tags.label_domains ${invalidDomains.join(',')}`)
        if (invalidPriorities.length) errors.push(`${slug}: invalid package_tags.deployment_priority ${invalidPriorities.join(',')}`)
        if (!asArray(tags.deployment_priority).length) errors.push(`${slug}: package_tags.deployment_priority must be non-empty`)
        if (!asArray(tags.label_domains).length) errors.push(`${slug}: package_tags.label_domains must be non-empty`)
      }
      for (const slug of Object.keys(rows)) {
        if (!patternSlugs.has(slug)) errors.push(`data/package-tags.json references unknown pattern '${slug}'`)
      }
    }
  }
}

// ── Stable catalogue classifier IDs ──
// Slugs remain the human-readable source identity. This append-only registry gives
// integrations a compact identifier without putting tenant Purview GUIDs in YAML.
const classifierIdsPath = join(BASE, 'data', 'classifier-ids.json')
if (!existsSync(classifierIdsPath)) {
  errors.push('data/classifier-ids.json missing — run npm run sync:classifier-ids')
} else {
  let registry
  try { registry = JSON.parse(readFileSync(classifierIdsPath, 'utf-8')) }
  catch (e) { errors.push(`data/classifier-ids.json parse error — ${e.message.split('\n')[0]}`) }

  if (registry) {
    if (registry.schema !== CLASSIFIER_ID_SCHEMA) errors.push(`data/classifier-ids.json schema must be ${CLASSIFIER_ID_SCHEMA}`)
    if (!Number.isInteger(registry.nextNumber) || registry.nextNumber < 1 || registry.nextNumber > 100000) {
      errors.push('data/classifier-ids.json nextNumber must be an integer from 1 through 100000')
    }
    const rows = registry.patterns
    if (!rows || typeof rows !== 'object' || Array.isArray(rows)) {
      errors.push('data/classifier-ids.json must contain a patterns object')
    } else {
      const seenIds = new Map()
      let maximumNumber = 0
      for (const [slug, classifierId] of Object.entries(rows)) {
        if (!CLASSIFIER_ID_PATTERN.test(classifierId)) {
          errors.push(`${slug}: invalid classifier ID '${classifierId}' (expected TP-00001 format)`)
          continue
        }
        if (seenIds.has(classifierId)) {
          errors.push(`${slug}: classifier ID '${classifierId}' is already assigned to '${seenIds.get(classifierId)}'`)
        }
        seenIds.set(classifierId, slug)
        maximumNumber = Math.max(maximumNumber, Number(classifierId.slice(3)))
      }
      for (const slug of patternSlugs) {
        if (!rows[slug]) errors.push(`${slug}: missing stable classifier ID`)
      }
      for (const slug of Object.keys(rows)) {
        if (!patternSlugs.has(slug)) warns.push(`${slug}: retired classifier ID is retained by the append-only registry`)
      }
      if (Number.isInteger(registry.nextNumber) && registry.nextNumber <= maximumNumber) {
        errors.push(`data/classifier-ids.json nextNumber must be greater than allocated ID TP-${String(maximumNumber).padStart(5, '0')}`)
      }
    }
  }
}

// ── replaced_by: a deprecated pattern's successor must be a live pattern ──
// compile.js publishes it in the catalog's `retired` map; the website 301s the
// retired URL there, so a missing or deprecated target would redirect into a 404.
for (const { f, slug, target } of replacedBy) {
  if (typeof target !== 'string' || !target.trim()) errors.push(`${f}: replaced_by must be a pattern slug`)
  else if (target === slug) errors.push(`${f}: replaced_by must not name the pattern itself`)
  else if (!patternSlugs.has(target)) errors.push(`${f}: replaced_by '${target}' is not an existing pattern slug`)
  else if (deprecatedSlugs.has(target)) errors.push(`${f}: replaced_by '${target}' is itself deprecated — point at its live replacement`)
}

// ── Collection integrity: every collection member must reference an existing pattern slug ──
// Recursive walk (mirrors compile.js walkDir) so a collection placed in a subdirectory —
// which compile.js WOULD ship — cannot be silently skipped by this integrity check.
const colDir = join(BASE, 'data', 'collections')
const walkYaml = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  const full = join(dir, e.name)
  return e.isDirectory() ? walkYaml(full) : (/\.ya?ml$/.test(e.name) ? [full] : [])
})
for (const file of walkYaml(colDir)) {
  const f = relative(colDir, file).replace(/\\/g, '/')
  let c
  try { c = yaml.load(readFileSync(file, 'utf-8')) }
  catch (e) { errors.push(`collections/${f}: YAML parse — ${e.message.split('\n')[0]}`); continue }
  const label = `collections/${typeof c?.slug === 'string' ? c.slug : f}`
  if (!Array.isArray(c?.patterns) || !c.patterns.length) { errors.push(`${label}: missing or empty 'patterns' member list`); continue }
  const seen = new Set()
  for (const m of c.patterns) {
    if (typeof m !== 'string' || !patternSlugs.has(m)) errors.push(`${label}: dangling member '${m}' — no pattern with that slug exists`)
    if (seen.has(m)) warns.push(`${label}: duplicate member '${m}'`)
    if (deprecatedSlugs.has(m)) warns.push(`${label}: member '${m}' is a deprecated pattern — check its deprecation_reason before shipping this pack`)
    seen.add(m)
  }
}

// Package blocks: PurviewDeploy recipes are assembled from them, so each must name live
// patterns only and no pattern may sit in two blocks.
const blockDir = join(BASE, 'data', 'blocks')
if (existsSync(blockDir)) {
  const blockFiles = new Map()
  for (const bf of readdirSync(blockDir).filter(f => f.endsWith('.json'))) {
    try { blockFiles.set(bf, JSON.parse(readFileSync(join(blockDir, bf), 'utf-8'))) }
    catch (e) { errors.push(`data/blocks/${bf}: JSON parse — ${e.message.split('\n')[0]}`) }
  }
  const activeSlugs = new Set([...patternSlugs].filter(s => !deprecatedSlugs.has(s)))
  errors.push(...validateBlocks(blockFiles, activeSlugs, deprecatedSlugs))
}

console.log(`CI check: ${errors.length} error(s), ${warns.length} warning(s)`)
for (const e of errors) console.log('  ERROR ' + e)
if (process.env.CI_VERBOSE) for (const w of warns) console.log('  warn  ' + w)
process.exit(errors.length ? 1 : 0)
