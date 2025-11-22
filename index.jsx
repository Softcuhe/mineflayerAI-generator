import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithCustomToken, signInAnonymously, onAuthStateChanged, signOut } from 'firebase/auth';
import { getFirestore, doc, setDoc, getDoc, collection, onSnapshot, addDoc, query, orderBy, arrayUnion, serverTimestamp, updateDoc, setLogLevel } from 'firebase/firestore';

// --- CONFIGURATION REQUIRED ---
// 1. GEMINI API KEY has been inserted here:
const API_KEY = "AIzaSyBmMZDWk9IizIsl4Dp8CGeqkrTMwGYpRqo"; 

// --- Global Variables (Provided by Canvas Environment) ---
const appId = typeof __app_id !== 'undefined' ? __app_id : 'mineflayer-ai-generator';
const firebaseConfig = JSON.parse(typeof __firebase_config !== 'undefined' ? __firebase_config : '{}');
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : null;


// --- Utility Functions ---

/**
 * Executes a function with exponential backoff for retries.
 * @param {Function} fn The function to execute.
 * @param {number} maxRetries Maximum number of retries.
 */
const withBackoff = async (fn, maxRetries = 5) => {
    let delay = 1000;
    for (let i = 0; i < maxRetries; i++) {
        try {
            return await fn();
        } catch (error) {
            if (i === maxRetries - 1) throw error;
            // console.warn(`Attempt ${i + 1} failed. Retrying in ${delay / 1000}s...`);
            await new Promise(resolve => setTimeout(resolve, delay));
            delay *= 2;
        }
    }
};

/**
 * Gemini API call to generate Mineflayer script.
 */
const generateScript = async (prompt) => {
    // This check is already in handleGenerate, but here as a failsafe
    if (!API_KEY) {
        throw new Error("API Key is missing. Please set the API_KEY variable in App.jsx.");
    }
    
    const systemPrompt = `You are an expert Mineflayer code generator. The user provides a requirement for a script. Your response must be a single JSON object containing two fields: "script" (the complete Node.js/Mineflayer code) and "description" (a brief, professional summary of what the script does and its requirements). The script must use 'mineflayer' and require the bot to log into a server.`;
    
    const userQuery = `Generate a Mineflayer script based on this requirement: "${prompt}"`;
    // Ensure the model is correct and the key is appended
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=${API_KEY}`;
    
    const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
                type: "OBJECT",
                properties: {
                    script: { type: "STRING" },
                    description: { type: "STRING" }
                },
                propertyOrdering: ["script", "description"]
            }
        },
    };

    return withBackoff(async () => {
        const response = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            // Include status code in the error
            throw new Error(`API call failed with status ${response.status}. Check your API Key and network.`);
        }

        const result = await response.json();
        const jsonText = result.candidates?.[0]?.content?.parts?.[0]?.text;
        
        if (!jsonText) {
            const blockReason = result.candidates?.[0]?.safetyRatings ? " (blocked by safety settings)" : "";
            throw new Error("Invalid response from AI model. Could not extract content" + blockReason);
        }
        
        // This will throw if the model returns malformed JSON, which we want to catch.
        return JSON.parse(jsonText);
    });
};

// --- Firebase Paths ---
const getProfileDocRef = (db, userId) => doc(db, 'artifacts', appId, 'users', userId, 'profile', 'data');
const getWorkshopCollectionRef = (db) => collection(db, 'artifacts', appId, 'public', 'data', 'workshop_posts');


// --- Main App Component ---

const App = () => {
    // 1. Core State
    const [currentTab, setCurrentTab] = useState('Workspace');
    const [theme, setTheme] = useState('dark');
    const [isAuthReady, setIsAuthReady] = useState(false);
    const [user, setUser] = useState(null);
    const [db, setDb] = useState(null);
    const [auth, setAuth] = useState(null);

    // 2. Data State
    const [profile, setProfile] = useState({ name: 'User', bio: 'New Mineflayer Coder', imageUrl: 'https://placehold.co/100x100/10b981/ffffff?text=U' });
    const [workshopPosts, setWorkshopPosts] = useState([]);
    
    // 3. Workspace State
    const [prompt, setPrompt] = useState('');
    const [generatedCode, setGeneratedCode] = useState(null);
    const [isGenerating, setIsGenerating] = useState(false);
    const [workspaceError, setWorkspaceError] = useState(null);
    
    // 4. Profile Form State (Ensures consistent hook order)
    const [pName, setPName] = useState(profile.name);
    const [pBio, setPBio] = useState(profile.bio);
    const [pImageUrl, setPImageUrl] = useState(profile.imageUrl);
    const [isSaving, setIsSaving] = useState(false);
    const [saveMessage, setSaveMessage] = useState(null);

    // 5. Workshop Search State
    const [searchQuery, setSearchQuery] = useState('');

    // --- Synchronize Profile Form State ---
    useEffect(() => {
        setPName(profile.name);
        setPBio(profile.bio);
        setPImageUrl(profile.imageUrl);
    }, [profile]);
    
    // --- Firebase Initialization & Auth ---
    useEffect(() => {
        if (!firebaseConfig || Object.keys(firebaseConfig).length === 0) {
            return;
        }

        try {
            const app = initializeApp(firebaseConfig);
            const firestore = getFirestore(app);
            const authentication = getAuth(app);
            setLogLevel('Debug'); // Enable Firestore logging

            setDb(firestore);
            setAuth(authentication);

            // Initial sign-in (Custom Token or Anonymous)
            const initialSignIn = async () => {
                try {
                    if (initialAuthToken) {
                        await signInWithCustomToken(authentication, initialAuthToken);
                    } else {
                        // This handles the "guest account" requirement
                        await signInAnonymously(authentication);
                    }
                } catch (e) {
                    console.error("Initial authentication failed, attempting anonymous sign-in as fallback:", e);
                    // Ensure we sign in anonymously even if custom token fails
                    try {
                        await signInAnonymously(authentication);
                    } catch (eAnon) {
                        console.error("Anonymous sign-in also failed.", eAnon);
                    }
                }
            };

            // Set up the Auth State Listener
            const unsubscribe = onAuthStateChanged(authentication, async (currentUser) => {
                setUser(currentUser);
                setIsAuthReady(true);
                
                // Fetch profile only if a user is confirmed
                if (currentUser && firestore) {
                    const profileRef = getProfileDocRef(firestore, currentUser.uid);
                    const profileSnap = await getDoc(profileRef);
                    if (profileSnap.exists()) {
                        setProfile(profileSnap.data());
                    }
                }
            });
            
            initialSignIn();

            return () => unsubscribe();
        } catch (e) {
            console.error("Firebase initialization failed:", e);
        }
    }, []);

    const userId = useMemo(() => user?.uid || null, [user]);

    // --- Profile Data Handling ---
    const updateProfile = useCallback(async (newProfileData) => {
        // Guard Firestore operation
        if (!db || !userId) {
            console.error("Cannot update profile: DB not ready or User not authenticated.");
            return;
        }
        try {
            const profileRef = getProfileDocRef(db, userId);
            // Use setDoc with merge to create or update the profile
            await setDoc(profileRef, newProfileData, { merge: true });
            setProfile(prev => ({ ...prev, ...newProfileData }));
            setSaveMessage('Profile updated successfully!');
        } catch (error) {
            console.error("Error updating profile:", error);
            setSaveMessage('Failed to save profile changes.');
        }
    }, [db, userId]);


    // --- Workshop Data Handling (Realtime) ---
    useEffect(() => {
        // Guard Firestore operation: ONLY run if DB is initialized AND we have confirmed auth state readiness
        if (!db || !isAuthReady || !userId) return;

        const workshopRef = getWorkshopCollectionRef(db);
        const q = query(workshopRef, orderBy('timestamp', 'desc')); // Default sort by timestamp descending

        const unsubscribe = onSnapshot(q, (snapshot) => {
            const posts = [];
            snapshot.forEach(doc => {
                const data = doc.data();
                posts.push({ id: doc.id, ...data });
            });
            setWorkshopPosts(posts); // Posts are now sorted by Firestore query
        }, (error) => {
            console.error("Error fetching workshop data (Check Firestore Security Rules!):", error);
            // The user must be authenticated (which signInWithCustomToken or signInAnonymously does) 
            // and the public path /artifacts/{appId}/public/data/workshop_posts must allow 'read' 
            // for authenticated users (request.auth != null).
        });

        return () => unsubscribe();
    }, [db, isAuthReady, userId]);

    // --- Auth Handlers ---
    const handleGoogleSignIn = async () => {
        if (!auth) return;
        
        // IMPORTANT: The 'auth/unauthorized-domain' error is a configuration issue.
        // The domain of the iframe/sandbox must be registered in the Firebase console.
        alert("If this sign-in fails with 'auth/unauthorized-domain', please ensure the domain of this application environment is listed in your Firebase Console's Auth settings.");
        
        const provider = new GoogleAuthProvider();
        try {
            await signInWithPopup(auth, provider);
        } catch (error) {
            console.error("Google Sign-In failed:", error.message);
        }
    };

    const handleSignOut = async () => {
        if (!auth) return;
        setGeneratedCode(null);
        setProfile({ name: 'User', bio: 'New Mineflayer Coder', imageUrl: 'https://placehold.co/100x100/10b981/ffffff?text=U' });
        try {
            await signOut(auth);
            // After sign out, we let the onAuthStateChanged listener handle the transition to anonymous user
        } catch (error) {
            console.error("Sign out failed:", error);
        }
    };

    const toggleTheme = () => {
        setTheme(prev => prev === 'dark' ? 'light' : 'dark');
    };

    const containerClasses = `min-h-screen transition-colors duration-500 ${theme === 'dark' ? 'bg-gray-900 text-gray-100' : 'bg-gray-50 text-gray-900'}`;
    const cardClasses = `p-6 rounded-xl shadow-2xl transition-all duration-300 ${theme === 'dark' ? 'bg-gray-800 ring-2 ring-emerald-500/20' : 'bg-white ring-2 ring-gray-200'}`;
    const inputClasses = `w-full p-3 rounded-lg border focus:ring-2 focus:ring-emerald-500 transition-all duration-200 ${theme === 'dark' ? 'bg-gray-700 border-gray-600 text-gray-100' : 'bg-gray-100 border-gray-300 text-gray-900'}`;
    const buttonClasses = (active = false) => `px-4 py-2 rounded-lg font-semibold transition-all duration-300 transform active:scale-95 shadow-lg ${active ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-emerald-500/50' : theme === 'dark' ? 'bg-gray-700 text-gray-200 hover:bg-gray-600' : 'bg-gray-200 text-gray-800 hover:bg-gray-300'}`;

    // --- Sub-Components ---

    const Header = () => (
        <header className={`py-4 shadow-lg sticky top-0 z-10 transition-colors duration-500 ${theme === 'dark' ? 'bg-gray-900/95 border-b border-emerald-500/30' : 'bg-white/95 border-b border-gray-200'} backdrop-blur-sm`}>
            <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col md:flex-row justify-between items-center space-y-3 md:space-y-0">
                <h1 className="text-3xl font-extrabold flex items-center">
                    <span className="text-emerald-500">Mineflayer</span> AI <span className="ml-2 text-lg font-light">| Botsmith</span>
                </h1>
                
                <nav className="flex space-x-2 md:space-x-4 overflow-x-auto pb-1">
                    {['Workspace', 'Workshop', 'Profile', 'Learn More'].map(tab => (
                        <button
                            key={tab}
                            className={buttonClasses(currentTab === tab)}
                            onClick={() => setCurrentTab(tab)}
                        >
                            {tab}
                        </button>
                    ))}
                    <a href="https://mineflayer.github.io/mineflayer/" target="_blank" rel="noopener noreferrer" className={buttonClasses()}>
                        Mineflayer Docs
                    </a>
                </nav>

                <div className="flex items-center space-x-3">
                    <button onClick={toggleTheme} className="p-2 rounded-full hover:bg-emerald-500/20 transition-colors">
                        {theme === 'dark' ? (
                            <svg className="w-6 h-6 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"></path></svg>
                        ) : (
                            <svg className="w-6 h-6 text-gray-700" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"></path></svg>
                        )}
                    </button>
                    {user ? (
                        <div className="flex items-center space-x-2">
                            <img src={profile.imageUrl} alt="Profile" className="w-8 h-8 rounded-full border-2 border-emerald-500" />
                            <button onClick={handleSignOut} className="text-sm text-red-400 hover:text-red-500 transition-colors">Sign Out</button>
                        </div>
                    ) : (
                        // Guest account is active via anonymous sign-in, but Google sign-in allows permanent identity.
                        <button onClick={handleGoogleSignIn} className={buttonClasses(true)}>
                            <svg className="w-4 h-4 mr-1 inline" fill="currentColor" viewBox="0 0 24 24"><path d="M22.56 12.25c0-.78-.07-1.54-.2-2.28h-9.82v4.36h5.5c-.24 1.25-.9 2.4-1.89 3.29l3.52 2.72c2.03-1.87 3.22-4.6 3.22-8.09z" fill="#4285f4"/><path d="M12.56 21.98c2.94 0 5.43-.97 7.23-2.62l-3.52-2.72c-.97.64-2.25 1.02-3.71 1.02-2.86 0-5.32-1.93-6.1-4.52H2.94v2.79c1.57 3.09 4.7 5.25 8.92 5.25z" fill="#34a853"/><path d="M6.46 13.91c-.13-.39-.21-.81-.21-1.24s.08-.85.21-1.24V8.64H2.94c-.45.89-.69 1.93-.69 3.07s.24 2.18.69 3.07l3.52-2.79z" fill="#fbbc05"/><path d="M12.56 5.37c1.57 0 2.97.53 4.09 1.5l3.14-3.14c-1.8-1.66-4.29-2.65-7.23-2.65-4.22 0-7.35 2.16-8.92 5.25l3.52 2.79c.78-2.59 3.24-4.52 6.1-4.52z" fill="#ea4335"/></svg>
                            Sign In with Google
                        </button>
                    )}
                </div>
            </div>
        </header>
    );

    const CodeDisplay = ({ code, description }) => (
        <div className="space-y-6">
            <h2 className={`text-2xl font-bold ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>Generated Script</h2>
            <div className={cardClasses}>
                <p className={`text-lg font-medium ${theme === 'dark' ? 'text-gray-300' : 'text-gray-700'}`}>{description}</p>
                <h3 className="text-xl font-semibold mt-4 mb-2 border-b border-dashed border-emerald-500/50 pb-1">Node.js Script:</h3>
                <pre className={`overflow-x-auto p-4 rounded-lg text-sm ${theme === 'dark' ? 'bg-gray-700 text-green-300' : 'bg-gray-100 text-green-800'}`}>
                    <code>{code}</code>
                </pre>
            </div>
            <PublishCodeForm code={code} description={description} />
        </div>
    );

    const PublishCodeForm = ({ code, description }) => {
        const [title, setTitle] = useState('');
        const [postDescription, setPostDescription] = useState(description);
        const [thumbnail, setThumbnail] = useState('https://placehold.co/400x200/22c55e/ffffff?text=Script+Thumbnail');
        const [isSubmitting, setIsSubmitting] = useState(false);
        const [publishMessage, setPublishMessage] = useState(null);

        if (!userId) {
            return (
                <div className="text-center p-8 rounded-xl bg-yellow-600/20 border border-yellow-500/50">
                    <p className="text-yellow-400 font-semibold">Sign in to publish your script to the Workshop!</p>
                </div>
            );
        }

        const handleSubmit = async (e) => {
            e.preventDefault();
            if (!db || !userId) return;
            setIsSubmitting(true);
            setPublishMessage(null);

            try {
                const workshopRef = getWorkshopCollectionRef(db);
                await addDoc(workshopRef, {
                    title,
                    description: postDescription,
                    script: code,
                    authorId: userId,
                    authorName: profile.name,
                    authorImage: profile.imageUrl,
                    thumbnailUrl: thumbnail,
                    timestamp: serverTimestamp(),
                    comments: []
                });
                setPublishMessage('✅ Script published successfully to the Workshop!');
                setGeneratedCode(null); // Clear workspace after publishing
                setTitle('');
            } catch (error) {
                console.error("Error publishing script:", error);
                setPublishMessage('❌ Failed to publish script. Check console/network for details.');
            } finally {
                setIsSubmitting(false);
            }
        };

        return (
            <form onSubmit={handleSubmit} className={cardClasses}>
                <h3 className={`text-xl font-bold mb-4 ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>Publish to Workshop</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label className="block mb-1 text-sm font-medium">Title/Caption</label>
                        <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required className={inputClasses} placeholder="Enter a descriptive title" />
                    </div>
                    <div>
                        <label className="block mb-1 text-sm font-medium">Thumbnail URL (Mock)</label>
                        <input type="url" value={thumbnail} onChange={(e) => setThumbnail(e.target.value)} className={inputClasses} placeholder="Image URL (e.g., placeholder.co)" />
                    </div>
                </div>
                <div className="mt-4">
                    <label className="block mb-1 text-sm font-medium">Description</label>
                    <textarea value={postDescription} onChange={(e) => setPostDescription(e.target.value)} required rows="3" className={inputClasses} placeholder="A short description for the gallery"></textarea>
                </div>
                <button
                    type="submit"
                    className={`w-full mt-6 py-3 text-white font-bold rounded-lg transition-all duration-300 transform active:scale-95 ${isSubmitting ? 'bg-emerald-400 cursor-not-allowed' : 'bg-emerald-600 hover:bg-emerald-700 shadow-xl shadow-emerald-500/40'}`}
                    disabled={isSubmitting || !userId}
                >
                    {isSubmitting ? 'Publishing...' : '🚀 Publish Script'}
                </button>
                {publishMessage && <p className="mt-3 text-center text-sm font-medium">{publishMessage}</p>}
            </form>
        );
    };

    const WorkshopPost = ({ post }) => {
        const [commentText, setCommentText] = useState('');
        const [isCommenting, setIsCommenting] = useState(false);
        const [showScript, setShowScript] = useState(false);

        const handleCommentSubmit = async (e) => {
            e.preventDefault();
            if (!db || !userId || !commentText.trim()) return;

            setIsCommenting(true);
            try {
                const postRef = doc(getWorkshopCollectionRef(db), post.id);
                
                // FIX: Use Date.now() instead of serverTimestamp() inside the arrayUnion object
                const newComment = {
                    text: commentText.trim(),
                    authorName: profile.name,
                    authorId: userId,
                    timestamp: Date.now() // FIX APPLIED HERE: Client-side timestamp
                };

                // Use arrayUnion to atomically add the comment
                await updateDoc(postRef, {
                    comments: arrayUnion(newComment)
                });

                setCommentText('');
            } catch (error) {
                console.error("Error adding comment:", error);
            } finally {
                setIsCommenting(false);
            }
        };
        
        // Ensure comments is an array for safety
        const comments = Array.isArray(post.comments) ? post.comments : [];

        const renderComments = () => {
            if (comments.length === 0) {
                return <p className="text-sm italic opacity-70">No comments yet.</p>;
            }
            
            // FIX: Sort using the numeric timestamp (milliseconds) now stored in 'timestamp'
            const sortedComments = [...comments].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

            return (
                <div className="space-y-3 max-h-40 overflow-y-auto pr-2">
                    {sortedComments.map((comment, index) => (
                        <div key={index} className={`p-2 rounded-lg ${theme === 'dark' ? 'bg-gray-700/50' : 'bg-gray-100'}`}>
                            <p className="text-sm font-medium">
                                <span className="font-bold text-emerald-500">{comment.authorName}</span>
                                <span className="opacity-70 ml-2 text-xs">
                                    {/* FIX: Use the numeric timestamp directly for Date object creation */}
                                    {comment.timestamp ? new Date(comment.timestamp).toLocaleDateString() : 'N/A'}
                                </span>
                            </p>
                            <p className="text-sm mt-1">{comment.text}</p>
                        </div>
                    ))}
                </div>
            );
        };

        return (
            <div className={cardClasses}>
                <div className="flex items-start mb-4 space-x-3">
                    <img src={post.authorImage} alt={post.authorName} className="w-10 h-10 rounded-full border-2 border-emerald-500 object-cover" />
                    <div>
                        <h4 className={`text-xl font-bold ${theme === 'dark' ? 'text-gray-100' : 'text-gray-800'}`}>{post.title}</h4>
                        <p className="text-sm opacity-80">By: <span className="text-emerald-400">{post.authorName}</span></p>
                    </div>
                </div>

                <img 
                    src={post.thumbnailUrl} 
                    alt="Script Thumbnail" 
                    className="w-full h-40 object-cover rounded-lg mb-4" 
                    onError={(e) => {
                        e.target.onerror = null; 
                        e.target.src="https://placehold.co/400x200/50fa7b/1f2937?text=No+Image"
                    }}
                />
                
                <p className="mb-4 text-sm">{post.description}</p>
                
                <button
                    onClick={() => setShowScript(!showScript)}
                    className="text-sm text-emerald-500 hover:text-emerald-400 font-semibold mb-4 transition-colors"
                >
                    {showScript ? 'Hide Script' : 'View Script'}
                </button>

                {showScript && (
                    <pre className={`overflow-x-auto p-3 rounded-lg text-xs mb-4 ${theme === 'dark' ? 'bg-gray-700 text-green-300' : 'bg-gray-100 text-green-800'}`}>
                        <code>{post.script}</code>
                    </pre>
                )}

                <h5 className="font-semibold mb-2">Comments ({comments.length})</h5>
                {renderComments()}

                {userId ? (
                    <form onSubmit={handleCommentSubmit} className="mt-4 flex space-x-2">
                        <input
                            type="text"
                            value={commentText}
                            onChange={(e) => setCommentText(e.target.value)}
                            placeholder="Add a comment..."
                            className={`flex-grow p-2 text-sm rounded-lg border focus:ring-1 focus:ring-emerald-500 transition-all duration-200 ${theme === 'dark' ? 'bg-gray-700 border-gray-600 text-gray-100' : 'bg-gray-100 border-gray-300 text-gray-900'}`}
                            disabled={isCommenting}
                        />
                        <button
                            type="submit"
                            className={`px-3 py-2 text-sm rounded-lg font-semibold transition-all transform active:scale-95 ${isCommenting ? 'bg-emerald-400' : 'bg-emerald-600 hover:bg-emerald-700'} text-white`}
                            disabled={isCommenting}
                        >
                            Post
                        </button>
                    </form>
                ) : (
                    <p className="text-sm mt-3 text-center text-yellow-400">Sign in to leave a comment.</p>
                )}
            </div>
        );
    };

    const Workshop = () => {
        const filteredPosts = workshopPosts.filter(post =>
            post.title?.toLowerCase().includes(searchQuery.toLowerCase()) ||
            post.description?.toLowerCase().includes(searchQuery.toLowerCase()) ||
            post.authorName?.toLowerCase().includes(searchQuery.toLowerCase())
        );

        return (
            <div className="space-y-6">
                <div className={cardClasses}>
                    <h2 className={`text-3xl font-bold mb-4 ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>Workshop: Community Scripts</h2>
                    <p className="mb-4 opacity-80">Explore Mineflayer scripts shared by the community. Find inspiration or helpful bots!</p>
                    <input
                        type="text"
                        placeholder="Search scripts by title, description, or author..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className={inputClasses}
                    />
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                    {filteredPosts.length > 0 ? (
                        filteredPosts.map(post => <WorkshopPost key={post.id} post={post} />)
                    ) : (
                        <p className={`text-center col-span-full py-10 text-xl ${theme === 'dark' ? 'text-gray-400' : 'text-gray-600'}`}>
                            {workshopPosts.length > 0 ? 'No results found for your search.' : 'The Workshop is empty! Be the first to publish a script.'}
                        </p>
                    )}
                </div>
            </div>
        );
    };
    
    // --- Rendered Tabs ---

    const renderContent = () => {
        if (!isAuthReady) {
            return (
                <div className="text-center p-10">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-emerald-500 mx-auto"></div>
                    <p className="mt-4 text-lg">Initializing authentication and database...</p>
                </div>
            );
        }

        switch (currentTab) {
            case 'Workspace':
                const handleGenerate = async () => {
                    if (!prompt.trim()) {
                        setWorkspaceError("Please enter a requirement for the Mineflayer bot.");
                        return;
                    }
                    if (API_KEY === "") {
                        setWorkspaceError("API Key is missing. Cannot generate code. Please insert your key into the 'API_KEY' variable at the top of App.jsx.");
                        return;
                    }

                    setIsGenerating(true);
                    setGeneratedCode(null);
                    setWorkspaceError(null);

                    try {
                        const result = await generateScript(prompt);
                        setGeneratedCode(result);
                    } catch (e) {
                        console.error("AI Generation Error:", e);
                        setWorkspaceError(`Failed to generate code: ${e.message}. Check the console for details, or verify your API key is correct and valid.`);
                    } finally {
                        setIsGenerating(false);
                    }
                };

                return (
                    <div className="space-y-8">
                        {API_KEY === "" && (
                            <div className="p-4 rounded-xl bg-red-800/50 border border-red-500">
                                <p className="font-bold text-red-300">🚨 Critical Setup Required:</p>
                                <p className="text-sm text-red-200 mt-1">The `API_KEY` variable at the top of `App.jsx` is empty. Please insert your Gemini API Key to enable code generation.</p>
                            </div>
                        )}
                        <div className={cardClasses}>
                            <h2 className={`text-3xl font-bold mb-4 ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>AI Code Generation Workspace</h2>
                            <p className="mb-6 opacity-80">Describe the behavior you want your Mineflayer bot to perform (e.g., "Make the bot constantly follow the nearest player and attack hostile mobs").</p>
                            
                            <textarea 
                                value={prompt} 
                                onChange={(e) => { setPrompt(e.target.value); setWorkspaceError(null); }} 
                                rows="4" 
                                className={inputClasses + ' mb-4'} 
                                placeholder="Your Mineflayer script requirement..."
                            />
                            
                            {workspaceError && <p className="text-red-500 mb-4">{workspaceError}</p>}
                            
                            <button
                                onClick={handleGenerate}
                                className={`w-full py-3 text-white font-bold rounded-lg transition-all duration-300 transform active:scale-95 shadow-xl shadow-emerald-500/40 ${isGenerating || API_KEY === "" ? 'bg-gray-500 cursor-not-allowed' : 'bg-emerald-600 hover:bg-emerald-700'}`}
                                disabled={isGenerating || API_KEY === ""}
                            >
                                {isGenerating ? (
                                    <div className="flex items-center justify-center">
                                        <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white mr-3"></div>
                                        Generating Script...
                                    </div>
                                ) : (
                                    '✨ Generate Mineflayer Script'
                                )}
                            </button>
                        </div>
                        
                        {generatedCode && <CodeDisplay code={generatedCode.script} description={generatedCode.description} />}
                    </div>
                );

            case 'Workshop':
                return <Workshop />;

            case 'Profile':
                const handleProfileSubmit = async (e) => {
                    e.preventDefault();
                    if (!userId) {
                        setSaveMessage("Please sign in to save your profile.");
                        return;
                    }
                    setIsSaving(true);
                    setSaveMessage(null);
                    await updateProfile({ name: pName, bio: pBio, imageUrl: pImageUrl });
                    setIsSaving(false);
                };

                return (
                    <div className="max-w-3xl mx-auto space-y-6">
                        <div className={cardClasses}>
                            <h2 className={`text-3xl font-bold mb-6 ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>My Profile (User ID: {userId || 'N/A'})</h2>
                            
                            <div className="flex items-center space-x-6 mb-8">
                                <img src={profile.imageUrl} alt="Profile" className="w-24 h-24 rounded-full border-4 border-emerald-500 object-cover" />
                                <div>
                                    <p className="text-2xl font-semibold">{profile.name}</p>
                                    <p className="opacity-70">{profile.bio}</p>
                                </div>
                            </div>

                            <form onSubmit={handleProfileSubmit} className="space-y-4">
                                <div>
                                    <label className="block mb-1 font-medium">Display Name</label>
                                    <input type="text" value={pName} onChange={(e) => setPName(e.target.value)} required className={inputClasses} />
                                </div>
                                <div>
                                    <label className="block mb-1 font-medium">Bio</label>
                                    <textarea value={pBio} onChange={(e) => setPBio(e.target.value)} rows="2" className={inputClasses}></textarea>
                                </div>
                                <div>
                                    <label className="block mb-1 font-medium">Profile Picture URL</label>
                                    <input type="url" value={pImageUrl} onChange={(e) => setPImageUrl(e.target.value)} className={inputClasses} />
                                </div>
                                
                                <button
                                    type="submit"
                                    className={`w-full py-3 text-white font-bold rounded-lg transition-all duration-300 transform active:scale-95 ${isSaving ? 'bg-emerald-400 cursor-not-allowed' : 'bg-emerald-600 hover:bg-emerald-700 shadow-xl shadow-emerald-500/40'}`}
                                    disabled={isSaving || !userId}
                                >
                                    {isSaving ? 'Saving...' : 'Save Profile Changes'}
                                </button>
                                {saveMessage && <p className={`mt-3 text-center text-sm font-medium ${saveMessage.startsWith('Profile saved') ? 'text-emerald-500' : 'text-red-500'}`}>{saveMessage}</p>}
                            </form>
                        </div>
                        
                        <div className={cardClasses}>
                            <h3 className="text-xl font-bold mb-4">Theme Settings</h3>
                            <button
                                onClick={toggleTheme}
                                className={buttonClasses(theme === 'dark')}
                            >
                                Switch to {theme === 'dark' ? 'Light Mode ☀️' : 'Dark Mode 🌙'}
                            </button>
                        </div>
                    </div>
                );

            case 'Learn More':
                return (
                    <div className="max-w-4xl mx-auto space-y-6">
                        <div className={cardClasses}>
                            <h2 className={`text-3xl font-bold mb-4 ${theme === 'dark' ? 'text-emerald-400' : 'text-emerald-600'}`}>About Botsmith AI Code Generator</h2>
                            <p className="text-lg opacity-90">
                                This platform, Botsmith, leverages the power of the Gemini AI to generate functional Mineflayer scripts instantly based on natural language prompts.
                                Mineflayer is a sophisticated library for creating autonomous Minecraft bots with NodeJS.
                            </p>
                            <p className="mt-4 opacity-80">
                                Our goal is to drastically reduce the development time for new bot behaviors, allowing developers to focus on complex logic rather than boilerplate code. Simply describe what your bot should do in the **Workspace**, and the AI will draft the script for you.
                            </p>
                        </div>
                        <div className={cardClasses}>
                            <h3 className="text-2xl font-bold mb-4 text-emerald-500">How It Works</h3>
                            <ul className="list-disc ml-6 space-y-2 opacity-80">
                                <li>**API Key:** The Gemini API Key has been inserted to enable code generation.</li>
                                <li>**Workspace:** Uses the Gemini 2.5 Flash model with structured JSON output to ensure accurate script and description formatting.</li>
                                <li>**Workshop (Data Persistence):** A public gallery powered by Google Cloud Firestore. The bug with comments has been fixed by using client-side timestamps instead of nested `serverTimestamp()`.</li>
                                <li>**Authentication:** Uses Firebase Authentication. The `auth/unauthorized-domain` error means you must register the specific URL where this application is embedded in your Firebase Console's Auth settings.</li>
                                <li>**Design:** Built with React and styled using Tailwind CSS for a modern, responsive, and "tween" (smoothly animated) user experience.</li>
                            </ul>
                        </div>
                    </div>
                );

            default:
                return null;
        }
    };

    return (
        <div className={containerClasses} data-theme={theme}>
            <Header />
            <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 md:py-12">
                {renderContent()}
            </main>
            <footer className={`py-4 mt-10 text-center text-sm opacity-60 ${theme === 'dark' ? 'bg-gray-800' : 'bg-gray-200'}`}>
                &copy; {new Date().getFullYear()} Botsmith AI | Powered by Gemini & Mineflayer | User ID: {userId || 'Signing in...'}
            </footer>
        </div>
    );
};

export default App;
