import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import './MoodFinder.css';

const moods = [
  {
    id: 'fresh',
    label: 'Fresh',
    title: 'Sunlit & bright',
    family: 'fresh',
    image: '/stock/mood-citrus.jpg',
    alt: 'Lemons ripening on a leafy branch',
    notes: ['Bergamot', 'Lemon', 'Green tea'],
    copy: 'Crisp citrus and cool green leaves for mornings, linen shirts and days that call for a clean signature.',
  },
  {
    id: 'floral',
    label: 'Floral',
    title: 'Soft & romantic',
    family: 'floral',
    image: '/stock/mood-floral.jpg',
    alt: 'Tulips in a white vase on a sunlit windowsill',
    notes: ['Rose', 'Jasmine', 'Orange blossom'],
    copy: 'Petals warmed by the window — dewy, generous and quietly unforgettable for evenings out.',
  },
  {
    id: 'woody',
    label: 'Woody',
    title: 'Deep & grounded',
    family: 'woody',
    image: '/generated/woody-still.jpg',
    alt: 'Amber perfume bottle beside cedarwood and cinnamon',
    notes: ['Sandalwood', 'Cedar', 'Amber'],
    copy: 'Dry woods, resin and a trace of smoke for cooler weather and the people who remember you at dusk.',
  },
];

export default function MoodFinder() {
  const [activeId, setActiveId] = useState(moods[0].id);
  const active = moods.find((m) => m.id === activeId) ?? moods[0];

  return (
    <section className="mf-root" id="mood-finder" aria-labelledby="mood-heading">
      <div className="container">
        <div className="mf-head">
          <div>
            <p className="u-eyebrow">Not sure where to begin?</p>
            <h2 className="mf-title" id="mood-heading">Find your mood, then your fragrance.</h2>
          </div>
          <p className="mf-intro">
            Pick the feeling you want to wear. We&rsquo;ll point you to the houses
            and notes that do it best.
          </p>
        </div>

        <div className="mf-tabs" role="tablist" aria-label="Scent moods">
          {moods.map((m) => {
            const selected = m.id === activeId;
            return (
              <button
                key={m.id}
                type="button"
                role="tab"
                id={`mood-tab-${m.id}`}
                aria-selected={selected}
                aria-controls="mood-panel"
                className={`mf-tab${selected ? ' is-active' : ''}`}
                onClick={() => setActiveId(m.id)}
              >
                <span className="mf-tab-media">
                  <img src={m.image} alt="" loading="lazy" width="853" height="1280" />
                </span>
                <span className="mf-tab-meta">
                  <span className="mf-tab-kicker">Mood 0{moods.indexOf(m) + 1}</span>
                  <span className="mf-tab-name">{m.title}</span>
                  <span className="mf-tab-label">{m.label}</span>
                </span>
              </button>
            );
          })}
        </div>

        <div
          key={active.id}
          className="mf-panel"
          id="mood-panel"
          role="tabpanel"
          aria-labelledby={`mood-tab-${active.id}`}
        >
          <div className="mf-panel-copy">
            <p className="u-eyebrow mf-panel-eyebrow">{active.label} notes</p>
            <h3 className="mf-panel-title">{active.title}</h3>
            <p className="mf-panel-text">{active.copy}</p>
            <ul className="mf-notes" aria-label="Key notes">
              {active.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
            <Link to={`/shop?family=${active.family}`} className="btn btn--primary mf-cta">
              Explore {active.label.toLowerCase()} scents
              <ArrowRight size={15} strokeWidth={1.8} />
            </Link>
          </div>
          <div className="mf-panel-art" aria-hidden="true">
            <img src={active.image} alt="" width="853" height="1280" />
          </div>
        </div>
      </div>
    </section>
  );
}
