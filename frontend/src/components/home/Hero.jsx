import { Link } from 'react-router-dom';
import './Hero.css';

const trust = ['100% authentic', 'Discovery vials from ₹179', 'Ships across India'];

export default function Hero() {
  return (
    <section className="hero">
      <div className="hero-aura" aria-hidden="true">
        <span className="hero-ring hero-ring--one" />
        <span className="hero-ring hero-ring--two" />
        <span className="hero-spark hero-spark--one" />
        <span className="hero-spark hero-spark--two" />
      </div>

      <div className="hero-inner container">
        <div className="hero-copy">
          <p className="u-eyebrow hero-eyebrow">Independent houses · Curated in India</p>

          <h1 className="hero-title">
            Find the one you&rsquo;ll be <em>remembered</em> for.
          </h1>

          <p className="hero-lead">
            Niche perfume is worth trying before it is worth buying. Every house
            here ships in 2 ml vials first — so you commit to a bottle only once
            you have worn it for a week.
          </p>

          <div className="hero-cta">
            <Link to="/shop" className="btn btn--primary">Shop all fragrance</Link>
            <a href="#mood-finder" className="btn btn--outline">Find your mood</a>
          </div>

          <ul className="hero-trust">
            {trust.map((t) => <li key={t}>{t}</li>)}
          </ul>
        </div>

        <div className="hero-visual" aria-hidden="true">
          <div className="hero-frame">
            <img
              className="hero-bottle"
              src="/stock/hero-perfume.jpg"
              alt=""
              width="735"
              height="1280"
              fetchPriority="high"
            />
            <div className="hero-frame-shine" />
          </div>

          <div className="hero-chip hero-chip--top">
            <span className="hero-chip-k">2 ml</span>
            <span className="hero-chip-v">Try before you commit</span>
          </div>

          <div className="hero-chip hero-chip--bottom">
            <span className="hero-chip-k">8 houses</span>
            <span className="hero-chip-v">One discovery set</span>
          </div>
        </div>
      </div>
    </section>
  );
}
