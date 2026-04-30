// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { getDatabase } from "firebase/database";

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyDnB_wmNnuRozs2RvVfZy2l-b1CU8uy8m0",
  authDomain: "kayakradar24.firebaseapp.com",
  databaseURL: "https://kayakradar24-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "kayakradar24",
  storageBucket: "kayakradar24.firebasestorage.app",
  messagingSenderId: "170122805425",
  appId: "1:170122805425:web:8b30bd8e37a675a8a6e290"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);

// ★ Realtime Database を初期化
export const db = getDatabase(app);
