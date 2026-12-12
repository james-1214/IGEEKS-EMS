
import { createRoot } from 'react-dom/client';
import {
    lazy,
    Suspense,
    useState,
    startTransition
} from 'react';
import './styles.css';

const Student = lazy(() => import('./Student'));
const Admin = lazy(() => import('./Admin'));


const SITE = 'https://igeeksTechnologies.com';
const Arrow = () => <span className="ar">&rarr;</span>;
const SOC = [
    ['f', 'Facebook', 'M14 8h3V4h-3c-2.8 0-4 1.7-4 4v2H7v4h3v8h4v-8h3l1-4h-4V8.5c0-.3.2-.5 1-.5z'],
    ['x', 'X', 'M4 4l7.5 10L4 20h2l6.3-5.4L17 20h3l-7.8-10.4L19.4 4h-2l-5.8 5L8 4H4z'],
    ['in', 'LinkedIn', 'M5 9h3v10H5V9zm1.5-5a1.7 1.7 0 110 3.4 1.7 1.7 0 010-3.4zM10 9h3v1.5c.5-1 1.6-1.7 3.2-1.7 3 0 3.8 2 3.8 4.6V19h-3v-5c0-1.3-.3-2.3-1.6-2.3-1.4 0-1.9 1-1.9 2.4V19h-3V9z'],
    ['ig', 'Instagram', 'M7 3h10a4 4 0 014 4v10a4 4 0 01-4 4H7a4 4 0 01-4-4V7a4 4 0 014-4zm0 2a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2H7zm5 3a4 4 0 110 8 4 4 0 010-8zm0 2a2 2 0 100 4 2 2 0 000-4zm4.8-3.3a1 1 0 110 2 1 1 0 010-2z'],
    ['yt', 'YouTube', 'M21.6 7.2a2.5 2.5 0 00-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4A2.5 2.5 0 002.4 7.2C2 8.8 2 12 2 12s0 3.2.4 4.8a2.5 2.5 0 001.8 1.8C5.8 19 12 19 12 19s6.2 0 7.8-.4a2.5 2.5 0 001.8-1.8c.4-1.6.4-4.8.4-4.8s0-3.2-.4-4.8zM10 15V9l5 3-5 3z']
];
const QUICK = [['Home', ''], ['Internships', '/internships'], ['VTU MoU', '/vtu-mou'], ['About Us', '/about'], ['Contact', '/contact']];
const EXPLORE = [['FAQs', '/faqs'], ['Refund Policy', '/refund-policy'], ['Privacy Policy', '/privacy-policy'], ['Blog', '/blog']];

const Footer = () => (
    <footer className="foot">
        <div className="foot-in">
            <div className="fc fabout">
                <h3>About Us</h3>
                <p>
                    <b>Igeeks</b> is India&rsquo;s no.1 Internship platform in
                    Engineering, MBA, Commerce &amp; Management, and other
                    streams. Igeeks is here to help bridge the gap between a
                    students&rsquo; classroom environment and their workplace
                    atmosphere.
                </p>
                <div className="soc">
                    {SOC.map(([k, n, d]) => (
                        <a key={k} href={SITE} target="_blank" rel="noreferrer" aria-label={n} title={n}>
                            <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><path d={d} /></svg>
                        </a>
                    ))}
                </div>
            </div>
            <div className="fc">
                <h3>Quick Links</h3>
                <ul>{QUICK.map(([l, h]) => <li key={l}><a href={SITE + h} target="_blank" rel="noreferrer"><Arrow />{l}</a></li>)}</ul>
            </div>
            <div className="fc">
                <h3>Explore</h3>
                <ul>{EXPLORE.map(([l, h]) => <li key={l}><a href={SITE + h} target="_blank" rel="noreferrer"><Arrow />{l}</a></li>)}</ul>
            </div>
            <div className="fc">
                <h3>Contact us</h3>
                <p className="addr">
                    <span className="pin">&#128205;</span>
                    <span>IGeekS Technologies<br />No: 19, MN Complex,<br />2nd Cross, Sampige Main Road,<br />Malleswaram,<br />Bangalore - 560003</span>
                </p>
                <p className="addr"><span className="pin">&#9993;</span><a href="mailto:info@igeekstechnologies.com">info@igeekstechnologies.com</a></p>
            </div>
        </div>
        <div className="foot-bar">&copy; {new Date().getFullYear()} Igeeks Technologies &middot; Internship Assessment Management System</div>
    </footer>
);

const App = () => {
    const [v, setV] = useState('student');
    const [stu, setStu] = useState({ name: '', step: '' });
    const [sk, setSk] = useState(0);
    const [t, setT] = useState(
        () => document.documentElement.dataset.theme || 'light'
    );

    const switchView = (view) => {
        startTransition(() => {
            setV(view);
        });
    };

    const flip = () => {
        const n = t === 'dark' ? 'light' : 'dark';

        document.documentElement.dataset.theme = n;

        try {
            localStorage.setItem('theme', n);
        } catch {}

        setT(n);
    };

    const logout = () => {
        setStu({ name: '', step: '' });
        setSk(k => k + 1);
    };

    return (
        <>
            <header>
                <div className="logo">
                    <img
                        src={`${import.meta.env.BASE_URL}logo.png`}
                        alt="iGeeks – Bridging Technology"
                    />
                    <small>Test System</small>
                </div>

                {v === 'student' && stu.name ? (
                    <div className="who">
                        <span className="chip g">
                            👤 {stu.name}
                        </span>

                        {stu.step !== 'exam' && (
                            <button
                                className="btn s alt"
                                onClick={logout}
                            >
                                Log out
                            </button>
                        )}
                    </div>
                ) : (
                    <div className="seg">
                        {[
                            ['student', 'Student exam'],
                            ['admin', 'Admin panel']
                        ].map(([k, l]) => (
                            <button
                                key={k}
                                className={v === k ? 'on' : ''}
                                onClick={() => switchView(k)}
                            >
                                {l}
                            </button>
                        ))}
                    </div>
                )}

                <button
                    className="theme"
                    onClick={flip}
                    aria-label={
                        t === 'dark'
                            ? 'Switch to light mode'
                            : 'Switch to dark mode'
                    }
                    title={t === 'dark' ? 'Light mode' : 'Dark mode'}
                >
                    {t === 'dark' ? '☀️' : '🌙'}
                </button>
            </header>

            <main className={v === 'admin' ? 'wide' : ''}>
                <Suspense
                    fallback={
                        <div className="loading">
                            Loading application...
                        </div>
                    }
                >
                    {v === 'student' ? (
                        <Student
                            key={sk}
                            onUser={setStu}
                        />
                    ) : (
                        <Admin />
                    )}
                </Suspense>
            </main>

            {!(v === 'student' && stu.step === 'exam') && <Footer />}
        </>
    );
};

createRoot(document.getElementById('root')).render(<App />);
