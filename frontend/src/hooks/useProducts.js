import { useCallback, useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { productService } from '../services/product.service.js';
import { withImagesAll } from '../utils/placeholder.js';

/**
 * Fetches the listing for the current URL. Re-runs whenever the path or the
 * query string changes — the URL stays the single source of truth from Phase 4.
 */
export function useProducts() {
  const { categorySlug } = useParams();
  const { search } = useLocation();
  const requestKey = `${categorySlug ?? ''}${search}`;

  const [result, setResult] = useState({ items: [], meta: null, error: null, key: null });

  /* Keeps the previous results on screen while new ones load, so toggling a
     filter doesn't collapse the page to an empty box and bounce the scroll. */
  useEffect(() => {
    let cancelled = false;

    productService
      .list({ categorySlug, search })
      .then(({ data, meta: m }) => {
        if (cancelled) return;
        setResult({ items: withImagesAll(data), meta: m, error: null, key: requestKey });
      })
      .catch((err) => {
        /* A superseded request means a newer one is already in flight —
           do NOT clear loading or show an error, or the UI flickers an
           error for every keystroke in a filter. */
        if (cancelled || err.aborted) return;
        setResult((prev) => ({ ...prev, error: err.message, key: requestKey }));
      });

    /* Ignores the previous request on every change. Without this, a slow
       response for "woody" can arrive AFTER a fast one for "woody+floral"
       and overwrite it — the classic listing race condition. */
    return () => { cancelled = true; };
  }, [categorySlug, search, requestKey]);

  const loading = result.key !== requestKey;
  const hasLoadedOnce = result.key !== null;

  return {
    items: result.items,
    meta: result.meta,
    loading,
    error: loading ? null : result.error,
    isFirstLoad: loading && !hasLoadedOnce,
  };
}

/** Single product plus its related items. */
export function useProduct(slug) {
  const [result, setResult] = useState({
    product: null, related: [], error: null, notFound: false, key: null,
  });

  useEffect(() => {
    let cancelled = false;

    productService
      .getBySlug(slug)
      .then((p) => {
        if (cancelled) return null;
        setResult({
          product: withImagesAll([p])[0], related: [], error: null, notFound: false, key: slug,
        });
        // Related is secondary — fetch after, and never block the page on it.
        return productService.getRelated(slug);
      })
      .then((list) => {
        if (cancelled || !list) return;
        setResult((prev) => (prev.key === slug ? { ...prev, related: withImagesAll(list) } : prev));
      })
      .catch((err) => {
        if (cancelled || err.aborted) return;
        setResult({
          product: null,
          related: [],
          error: err.status === 404 ? null : err.message,
          notFound: err.status === 404,
          key: slug,
        });
      });

    return () => { cancelled = true; };
  }, [slug]);

  const loading = result.key !== slug;

  return {
    product: loading ? null : result.product,
    related: result.related,
    loading,
    notFound: loading ? false : result.notFound,
    error: loading ? null : result.error,
  };
}

/** The three homepage rails in one request. */
export function useHomepage() {
  const [data, setData] = useState({ featured: [], newArrivals: [], bestSellers: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [request, setRequest] = useState(0);

  useEffect(() => {
    let cancelled = false;

    productService
      .homepage()
      .then((d) => {
        if (cancelled) return;
        setData({
          featured: withImagesAll(d.featured),
          newArrivals: withImagesAll(d.newArrivals),
          bestSellers: withImagesAll(d.bestSellers),
        });
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled || err.aborted) return;
        setError(err.message);
        setLoading(false);
      });

    return () => { cancelled = true; };
  }, [request]);

  const retry = useCallback(() => {
    setLoading(true);
    setError(null);
    setRequest((n) => n + 1);
  }, []);

  return { ...data, loading, error, retry };
}